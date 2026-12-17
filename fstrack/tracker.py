"""Turns a stream of telemetry into logged flights.

Phases:
    idle      no flight in progress
    taxi_out  moving on the ground before takeoff (block off has happened)
    airborne  in the air
    landed    on the ground after a landing (rollout / taxi in)

A flight is saved when the aircraft stops after landing (engines off, or parked
for a few minutes), and thrown away if it ends without ever leaving the ground.
"""

from __future__ import annotations

import logging
from collections import deque

from .airports import AirportDB
from .hangar import Hangar
from .logbook import Logbook
from .models import Telemetry, haversine_nm
from .plan import PlanManager

log = logging.getLogger(__name__)

TAXI_START_KT = 5.0  # ground speed that counts as "block off"
LIFTOFF_KT = 40.0  # airborne and at least this fast (or AGL below) counts as takeoff
LIFTOFF_AGL_FT = 20.0
STOPPED_KT = 1.0
PARKED_ENGINES_OFF_S = 5.0  # stopped with engines off this long -> block on
PARKED_ENGINES_ON_S = 180.0  # stopped with engines running this long -> block on
BOUNCE_WINDOW_S = 10.0  # re-touchdown within this time is a bounce, not a new landing
TOUCHDOWN_LOOKBACK_S = 1.5  # use the worst sink rate in this window before touchdown
LANDING_SETTLE_S = 2.0  # after touchdown: wait this long for the sim's touchdown value and peak G
LATCH_ARM_AGL_FT = 30.0  # the sim's touchdown value seen above this height belongs to an earlier landing
MIN_LOGGED_NM = 2.0  # unfinished flights shorter than this are not worth keeping
POINT_INTERVAL_AIR_S = 5.0
POINT_INTERVAL_GROUND_S = 10.0
POINT_HEADING_CHANGE = 5.0  # a point every 5 degrees of turn: enough for the map to draw smooth curves
FLUSH_INTERVAL_S = 30.0
# The sim stopped answering (a freeze, a long load, a crash): the flight stays open this long, and
# carries on if the sim comes back with the aircraft where it could have got to in the meantime.
SUSPEND_GRACE_S = 15 * 60.0
GATE_POINTS_MAX = 600  # parked position, pushback and slow moves, kept before block off so the line starts at the gate
GATE_POINT_MIN_M = 5.0


class FlightTracker:
    def __init__(self, logbook: Logbook, airports: AirportDB | None = None, plans: PlanManager | None = None):
        self.logbook = logbook
        self.airports = airports
        self.plans = plans
        self.settings = getattr(plans, "settings", None)
        self.hangar = Hangar(logbook)
        self._reset()
        # A flight left going when FSTrack last closed (an update, say): carried on if the aircraft
        # turns out to be where it was. Older ones are closed now.
        self.resumable: tuple[dict, tuple] | None = None
        for row, last in logbook.unfinished():
            if self.resumable is None and last is not None:
                self.resumable = (row, last)
            else:
                self._close_left_over(row)

    # ------------------------------------------------------------------ state
    def _reset(self) -> None:
        self.phase = "idle"
        self.flight_id: int | None = None
        self.flight: dict = {}
        self.prev: Telemetry | None = None
        self.vs_history: deque[tuple[float, float]] = deque()
        self.stopped_since: float | None = None
        self.last_touchdown: float | None = None
        self.latch_before: float | None = None  # sim's touchdown value from before this landing
        self.settle_until: float | None = None  # a landing is being measured until then
        self.latch_used = False
        self.points: list[tuple] = []
        self.last_point: tuple[float, float] | None = None  # (t, heading)
        self.last_flush = 0.0
        self.suspended_at: float | None = None
        self.gate_points: list[tuple] = []  # before a flight: where the aircraft was parked, then pushback

    def status(self) -> dict:
        f = self.flight
        return {
            "phase": self.phase,
            "flight_id": self.flight_id,
            "dep_ident": f.get("dep_ident"),
            "block_off": f.get("block_off"),
            "takeoff": f.get("takeoff"),
            "landing": f.get("landing"),
            "distance_nm": round(f.get("distance_nm", 0.0), 1),
            "max_alt_ft": round(f.get("max_alt_ft", 0.0)),
            "landing_vs_fpm": f.get("landing_vs_fpm"),
            "landing_g": f.get("landing_g"),
            "landings": f.get("landings", 0),
            "plan_id": f.get("plan_id"),
            "callsign": f.get("callsign"),
        }

    # ------------------------------------------------------------------ input
    def update(self, t: Telemetry) -> list[str]:
        """Feed one sample. Returns the events it caused (for logging / UI)."""
        if t.paused or (abs(t.lat) < 0.01 and abs(t.lon) < 0.01):
            return []  # paused, or a sim menu reporting a null position
        events: list[str] = []
        prev = self.prev

        if self.resumable is not None and self.flight_id is None:
            events += self._try_resume(t)
            prev = self.prev

        if self.suspended_at is not None:
            # Back after the sim stopped answering: the same flight, unless it's another sim, or the
            # aircraft jumped further than it could have flown while away (a teleport, below). Not
            # the aircraft's name: MSFS gives its model code one time and its full title another.
            self.suspended_at = None
            if prev is not None and t.sim != prev.sim:
                events += self.end("another sim")
                prev = None
            else:
                log.info("Sim back: flight %s carries on", self.flight_id)

        if prev is not None and self._is_teleport(prev, t):
            events += self.end("teleport")
            prev = None

        if self.flight_id is not None and prev is not None:
            self.flight["distance_nm"] += haversine_nm(prev.lat, prev.lon, t.lat, t.lon)
            self.flight["max_alt_ft"] = max(self.flight["max_alt_ft"], t.alt_ft)
            if t.fuel_kg is not None:
                self.flight["fuel_on_kg"] = t.fuel_kg

        if not t.on_ground:
            self.vs_history.append((t.timestamp, t.vs_fpm))
        while self.vs_history and t.timestamp - self.vs_history[0][0] > TOUCHDOWN_LOOKBACK_S:
            self.vs_history.popleft()
        if not t.on_ground and t.agl_ft > LATCH_ARM_AGL_FT:
            self.latch_before = t.touchdown_vs_fpm

        handler = getattr(self, f"_on_{self.phase}")
        events += handler(t)
        if self.settle_until is not None and self.flight_id is not None:
            events += self._measure_landing(t)
        self.prev = t

        if self.flight_id is not None:
            self._record_point(t, force=bool(events))
            if events or t.timestamp - self.last_flush > FLUSH_INTERVAL_S:
                self._flush()
        else:
            self._note_gate(t)
        return events

    def suspend(self, now: float) -> list[str]:
        """The sim stopped answering. Keep the flight open for a while (see SUSPEND_GRACE_S) rather
        than ending it: a sim that froze or stuttered for a few seconds carries on the same flight.
        A flight parked after landing ends now, as closing the sim at the gate is normal."""
        if self.flight_id is None or (self.phase == "landed" and self.prev is not None
                                      and self.prev.ground_speed_kt <= STOPPED_KT):
            return self.end("disconnect")
        if self.suspended_at is None:
            self._flush()
            self.suspended_at = now
            log.info("Sim stopped answering: flight %s kept open for %d min", self.flight_id, SUSPEND_GRACE_S // 60)
        return []

    def expire(self, now: float) -> list[str]:
        """End a suspended flight once the sim has been away for longer than the grace period."""
        if self.resumable is not None and now - self.resumable[1][0] >= SUSPEND_GRACE_S:
            self._close_left_over(self.resumable[0])
            self.resumable = None
        if self.suspended_at is not None and now - self.suspended_at >= SUSPEND_GRACE_S:
            return self.end("disconnect")
        return []

    def shutdown(self) -> list[str]:
        """FSTrack is closing (often to update itself). A flight parked after landing is finished
        as before; one still going is saved as it is and left open, so FSTrack carries it on when
        it starts again, line and all, if the aircraft is still there."""
        if self.flight_id is None:
            return []
        if self.phase == "landed" and self.prev is not None and self.prev.ground_speed_kt <= STOPPED_KT:
            return self.end("disconnect")
        self._flush()
        log.info("Closing with flight %s going: left open to carry on", self.flight_id)
        return []

    def close_left_over(self) -> None:
        """Don't carry on the flight left going when FSTrack last closed (the logbook is being replaced)."""
        left, self.resumable = self.resumable, None
        if left is not None:
            self._close_left_over(left[0])

    def _try_resume(self, t: Telemetry) -> list[str]:
        row, last = self.resumable
        self.resumable = None
        lt, lat, lon, _alt, gs = last[:5]
        dt = max(0.1, t.timestamp - lt)
        plausible = max(gs or 0.0, t.ground_speed_kt, 100.0) * dt / 3600.0 * 3 + 1.0
        if row["sim"] != t.sim or dt > SUSPEND_GRACE_S or haversine_nm(lat, lon, t.lat, t.lon) > plausible:
            self._close_left_over(row)
            return []
        self.flight_id = row["id"]
        self.flight = {k: row.get(k) for k in (
            "sim", "aircraft", "dep_ident", "dep_name", "dep_lat", "dep_lon", "block_off", "takeoff",
            "landing_vs_fpm", "landing_g", "landing", "fuel_off_kg", "fuel_on_kg", "plan_id", "callsign",
            "registration")}
        self.flight["distance_nm"] = row.get("distance_nm") or 0.0
        self.flight["max_alt_ft"] = row.get("max_alt_ft") or 0.0
        self.flight["landings"] = row.get("landings") or 0
        if not t.on_ground:
            self.phase = "airborne"
        elif self.flight["landings"]:
            self.phase = "landed"
        elif self.flight["takeoff"]:
            self.phase = "airborne"  # landed while FSTrack was closed: the next sample is the touchdown
        else:
            self.phase = "taxi_out"
        self.last_flush = t.timestamp
        log.info("Carrying on flight %s (%s) from before FSTrack restarted", self.flight_id, self.phase)
        return []

    def _only_complete(self) -> bool:
        """Settings → Logbook: keep only flights flown from one airport to another."""
        return self.settings is not None and self.settings.get().get("logbook_keep") == "complete"

    def _close_left_over(self, row: dict) -> None:
        """A flight left open that won't be carried on: kept as incomplete, or dropped if it never
        got going (as when a flight ends without leaving the ground) or only complete flights are kept."""
        if self._only_complete() or not row.get("takeoff") or (
                not row.get("landings") and (row.get("distance_nm") or 0) < MIN_LOGGED_NM):
            self.logbook.delete_flight(row["id"])
        else:
            self.logbook.update_flight(row["id"], status="incomplete", notes="ended: FSTrack closed")

    def end(self, reason: str = "disconnect") -> list[str]:
        """The sim went away (or the aircraft was moved): close out the current flight."""
        if self.flight_id is None:
            self._reset()
            return []
        if self.phase == "taxi_out" or (self.flight["landings"] == 0 and self.flight["distance_nm"] < MIN_LOGGED_NM):
            self.logbook.delete_flight(self.flight_id)
            events = [f"discarded:{reason}"]
        elif self.phase == "landed" and self.prev is not None:
            events = self._complete(self.prev)
        elif self._only_complete():
            self.logbook.delete_flight(self.flight_id)
            events = [f"discarded:{reason}"]
        else:
            self._flush()
            self.logbook.update_flight(self.flight_id, status="incomplete", notes=f"ended: {reason}", **self._stats())
            events = [f"incomplete:{reason}"]
        self._reset()
        return events

    # ----------------------------------------------------------------- phases
    def _on_idle(self, t: Telemetry) -> list[str]:
        if self._lifted_off(t):
            # Started (or loaded) in the air: log from here, departure unknown.
            self._start(t, block_off=None, takeoff=t.timestamp)
            self.phase = "airborne"
            return ["started_airborne"]
        if t.ground_speed_kt > TAXI_START_KT:
            self._start(t, block_off=t.timestamp, takeoff=None)
            self.phase = "taxi_out"
            return ["block_off"]
        return []

    def _on_taxi_out(self, t: Telemetry) -> list[str]:
        if self._lifted_off(t):
            self.flight["takeoff"] = t.timestamp
            if self.flight["dep_ident"] is None:
                # The airport database may still have been loading at block off.
                dep = self._airport(self.flight["dep_lat"], self.flight["dep_lon"])
                self.flight["dep_ident"], self.flight["dep_name"] = dep["ident"], dep["name"]
            if not self.flight.get("plan_id"):  # plan imported after block off
                self._link_plan(self.flight["dep_lat"], self.flight["dep_lon"])
            self.logbook.update_flight(self.flight_id, takeoff=t.timestamp,
                                       dep_ident=self.flight["dep_ident"], dep_name=self.flight["dep_name"],
                                       plan_id=self.flight.get("plan_id"), callsign=self.flight.get("callsign"))
            self.phase = "airborne"
            return ["takeoff"]
        return []

    def _on_airborne(self, t: Telemetry) -> list[str]:
        if not t.on_ground:
            return []
        bounce = self.last_touchdown is not None and t.timestamp - self.last_touchdown < BOUNCE_WINDOW_S
        self.last_touchdown = t.timestamp
        self.phase = "landed"
        self.stopped_since = None
        if bounce:
            return ["bounce"]
        # A first figure from the sampled vertical speed; _measure_landing replaces it with the
        # sim's own touchdown value when it has one, and adds the peak G.
        sink = min((vs for _, vs in self.vs_history), default=t.vs_fpm)
        self.flight["landing_vs_fpm"] = round(sink)
        self.flight["landing_g"] = None
        self.flight["landing"] = t.timestamp
        self.flight["landings"] += 1
        self.settle_until, self.latch_used = t.timestamp + LANDING_SETTLE_S, False
        self.logbook.update_flight(self.flight_id, **self._stats())
        return [f"touchdown:{round(sink)}"]

    def _measure_landing(self, t: Telemetry) -> list[str]:
        """Just after touchdown: take the sim's touchdown sink rate and the peak G of the impact."""
        f = self.flight
        latch = t.touchdown_vs_fpm
        if not self.latch_used and latch is not None and latch != self.latch_before:
            f["landing_vs_fpm"], self.latch_used = round(latch), True  # first change only: not a bounce
        if t.g_force is not None:
            f["landing_g"] = round(max(f.get("landing_g") or 0.0, t.g_force), 2)
        if t.timestamp < self.settle_until:
            return []
        self.settle_until = None
        self.logbook.update_flight(self.flight_id, **self._stats())
        g = f["landing_g"]
        return [f"landing:{f['landing_vs_fpm']}:{'' if g is None else g}"]

    def _on_landed(self, t: Telemetry) -> list[str]:
        if not t.on_ground and self._lifted_off(t):
            self.phase = "airborne"
            return []  # touch-and-go or bounce; the next touchdown decides
        if t.ground_speed_kt > STOPPED_KT:
            self.stopped_since = None
            return []
        if self.stopped_since is None:
            self.stopped_since = t.timestamp
        parked_for = t.timestamp - self.stopped_since
        limit = PARKED_ENGINES_OFF_S if t.engines_running is False else PARKED_ENGINES_ON_S
        if parked_for >= limit:
            events = self._complete(t)
            self._reset()
            self.prev = t
            return events
        return []

    # ---------------------------------------------------------------- helpers
    def _note_gate(self, t: Telemetry) -> None:
        """No flight yet: remember where the aircraft was parked and everywhere it has moved since
        (pushback, stopping to start engines, creeping forward), so the flight's line starts at the
        gate rather than where it reached taxi speed. Starts again after a flight, or a teleport."""
        if not t.on_ground:
            self.gate_points = []
            return
        last = self.gate_points[-1] if self.gate_points else None
        if last is None or haversine_nm(last[1], last[2], t.lat, t.lon) * 1852 >= GATE_POINT_MIN_M:
            self.gate_points.append(self._point(t))
            del self.gate_points[:-GATE_POINTS_MAX]

    @staticmethod
    def _point(t: Telemetry) -> tuple:
        return (
            t.timestamp,
            round(t.lat, 6),
            round(t.lon, 6),
            round(t.alt_ft),
            round(t.ground_speed_kt),
            round(t.vs_fpm),
            round(t.heading),
            int(t.on_ground),
        )

    @staticmethod
    def _lifted_off(t: Telemetry) -> bool:
        return not t.on_ground and (t.ground_speed_kt > LIFTOFF_KT or t.agl_ft > LIFTOFF_AGL_FT)

    @staticmethod
    def _is_teleport(a: Telemetry, b: Telemetry) -> bool:
        dt = max(0.1, b.timestamp - a.timestamp)
        dist = haversine_nm(a.lat, a.lon, b.lat, b.lon)
        plausible = max(a.ground_speed_kt, b.ground_speed_kt, 100.0) * dt / 3600.0 * 3 + 1.0
        return dist > plausible

    def _airport(self, lat: float, lon: float) -> dict:
        a = self.airports.nearest(lat, lon) if self.airports else None
        return {"ident": a.ident, "name": a.name} if a else {"ident": None, "name": None}

    def _start(self, t: Telemetry, block_off: float | None, takeoff: float | None) -> None:
        dep = self._airport(t.lat, t.lon) if t.on_ground else {"ident": None, "name": None}
        # As corrected in the hangar, if it has been.
        aircraft, registration = self.hangar.resolve(t.aircraft, t.registration)
        self.flight = {
            "sim": t.sim,
            "aircraft": aircraft,
            "registration": registration or None,
            "dep_ident": dep["ident"],
            "dep_name": dep["name"],
            "dep_lat": t.lat,
            "dep_lon": t.lon,
            "block_off": block_off,
            "takeoff": takeoff,
            "distance_nm": 0.0,
            "max_alt_ft": t.alt_ft,
            "landing_vs_fpm": None,
            "landing_g": None,
            "landing": None,
            "landings": 0,
            "fuel_off_kg": t.fuel_kg if t.on_ground else None,
            "fuel_on_kg": t.fuel_kg,
            "plan_id": None,
            "callsign": None,
        }
        if t.on_ground:
            self._link_plan(t.lat, t.lon)
            self.points = self.gate_points  # the line starts where the aircraft was parked
        self.gate_points = []
        self.flight_id = self.logbook.create_flight(status="active", **self.flight)
        log.info("Flight %s started (%s) at %s", self.flight_id, t.sim, dep["ident"] or "unknown")

    def _link_plan(self, lat: float, lon: float) -> None:
        """Attach the loaded SimBrief plan if this flight departs from its origin."""
        plan = self.plans.match_origin(lat, lon) if self.plans else None
        if plan is None:
            return
        self.logbook.save_plan(plan, self.plans.get()[1])
        self.flight["plan_id"] = plan["ofp_id"]
        self.flight["callsign"] = plan["callsign"]
        log.info("Flight linked to SimBrief plan %s (%s)", plan["ofp_id"], plan["callsign"])

    def _stats(self) -> dict:
        f = self.flight
        return {
            "fuel_on_kg": f.get("fuel_on_kg"),
            "distance_nm": round(f["distance_nm"], 2),
            "max_alt_ft": round(f["max_alt_ft"]),
            "landing_vs_fpm": f["landing_vs_fpm"],
            "landing_g": f.get("landing_g"),
            "landing": f["landing"],
            "landings": f["landings"],
        }

    def _complete(self, t: Telemetry) -> list[str]:
        arr = self._airport(t.lat, t.lon)
        if self._only_complete() and not (self.flight.get("dep_ident") and arr["ident"]):
            # Started in the air, or departed or landed away from any known airport.
            self.logbook.delete_flight(self.flight_id)
            log.info("Flight %s not kept: departure or arrival airport unknown", self.flight_id)
            return ["discarded:unknown_airport"]
        self._record_point(t, force=True)
        self._flush()
        self.logbook.update_flight(
            self.flight_id,
            status="complete",
            arr_ident=arr["ident"],
            arr_name=arr["name"],
            arr_lat=t.lat,
            arr_lon=t.lon,
            block_on=t.timestamp,
            **self._stats(),
        )
        log.info("Flight %s complete at %s", self.flight_id, arr["ident"] or "unknown")
        return ["block_on"]

    def _record_point(self, t: Telemetry, force: bool = False) -> None:
        if self.last_point is not None and not force:
            last_t, last_hdg = self.last_point
            interval = POINT_INTERVAL_GROUND_S if t.on_ground else POINT_INTERVAL_AIR_S
            turned = abs((t.heading - last_hdg + 540) % 360 - 180) > POINT_HEADING_CHANGE
            if t.timestamp - last_t < interval and not turned:
                return
        self.points.append(self._point(t))
        self.last_point = (t.timestamp, t.heading)

    def _flush(self) -> None:
        if self.flight_id is None:
            return
        self.logbook.add_points(self.flight_id, self.points)
        self.points = []
        self.last_flush = self.prev.timestamp if self.prev else 0.0
        self.logbook.update_flight(self.flight_id, **self._stats())
