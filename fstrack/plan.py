"""User settings and the currently loaded SimBrief flight plan."""

from __future__ import annotations

import json
import logging
import threading
from pathlib import Path

from . import simbrief
from .models import Telemetry, haversine_nm
from .route import progress

log = logging.getLogger(__name__)

# weight_unit None: follow the plan's units. vatsim_record: keep recording VATSIM pilots' trails
# while FSTrack runs, even with the VATSIM layer off (see Vatsim.record_in_background).
# logbook_keep: "all" keeps every flight; "complete" keeps only flights flown from one airport to
# another (block off to block on, both airports known) and drops the rest when they end.
# discord_presence: show the flight on the user's Discord profile (others see it, so off at first).
DEFAULT_SETTINGS = {"simbrief_user": "", "weight_unit": None, "vatsim_record": True, "logbook_keep": "all",
                    "sayintentions_dev_key": "", "sayintentions_account_key": "", "discord_presence": False}
ORIGIN_MATCH_NM = 5.0


def public_settings(s: dict) -> dict:
    """Settings as pages see them: the SayIntentions keys only as whether there are any."""
    s = dict(s)
    s["sayintentions_key_set"] = bool(s.pop("sayintentions_dev_key", ""))
    s["sayintentions_account_set"] = bool(s.pop("sayintentions_account_key", ""))
    return s


class Settings:
    def __init__(self, path: Path):
        self.path = path
        self.lock = threading.Lock()
        self.data = dict(DEFAULT_SETTINGS)
        try:
            self.data.update(json.loads(path.read_text(encoding="utf-8")))
        except FileNotFoundError:
            pass
        except (OSError, ValueError) as exc:
            log.warning("Couldn't read settings, using defaults: %s", exc)

    def get(self) -> dict:
        with self.lock:
            return dict(self.data)

    def update(self, changes: dict) -> dict:
        clean = {}
        if "simbrief_user" in changes:
            clean["simbrief_user"] = str(changes["simbrief_user"] or "").strip()[:64]
        if "weight_unit" in changes:
            clean["weight_unit"] = changes["weight_unit"] if changes["weight_unit"] in ("kg", "lb") else None
        if "vatsim_record" in changes:
            clean["vatsim_record"] = bool(changes["vatsim_record"])
        for key in ("sayintentions_dev_key", "sayintentions_account_key"):
            if key in changes:
                clean[key] = "".join(str(changes[key] or "").split())[:200]
        if "discord_presence" in changes:
            clean["discord_presence"] = bool(changes["discord_presence"])
        if "logbook_keep" in changes:
            clean["logbook_keep"] = "complete" if changes["logbook_keep"] == "complete" else "all"
        with self.lock:
            self.data.update(clean)
            self.path.parent.mkdir(parents=True, exist_ok=True)
            tmp = self.path.with_suffix(".tmp")
            tmp.write_text(json.dumps(self.data, indent=2), encoding="utf-8")
            tmp.replace(self.path)
            return dict(self.data)


class PlanManager:
    """Holds the active plan (persisted across restarts) and tracks progress along it."""

    def __init__(self, data_dir: Path, settings: Settings, fetch=simbrief.fetch_ofp):
        self.path = data_dir / "simbrief_ofp.json"
        self.settings = settings
        self._fetch = fetch
        self.lock = threading.Lock()
        self.plan: dict | None = None
        self.html: str | None = None
        self.leg: int | None = None  # the leg being flown, once known
        self.last_progress: dict | None = None
        try:
            raw = json.loads(self.path.read_text(encoding="utf-8"))
            self._set(raw)
        except FileNotFoundError:
            pass
        except Exception as exc:  # noqa: BLE001
            log.warning("Couldn't load the saved SimBrief plan: %s", exc)

    def _set(self, raw: dict) -> dict:
        plan = simbrief.parse_ofp(raw)
        with self.lock:
            self.plan, self.html = plan, simbrief.ofp_html(raw)
            self.leg, self.last_progress = None, None
        return plan

    def import_latest(self) -> dict:
        raw = self._fetch(self.settings.get()["simbrief_user"])
        plan = self._set(raw)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.path.write_text(json.dumps(raw), encoding="utf-8")
        if self.settings.get()["weight_unit"] is None:
            self.settings.update({"weight_unit": plan["units"]})
        log.info("Imported SimBrief plan %s %s -> %s", plan["callsign"], plan["origin"]["icao"],
                 plan["destination"]["icao"])
        return plan

    def clear(self) -> None:
        with self.lock:
            self.plan = self.html = self.last_progress = self.leg = None
        self.path.unlink(missing_ok=True)

    def get(self) -> tuple[dict | None, str | None]:
        with self.lock:
            return self.plan, self.html

    def summary(self) -> dict | None:
        """Small version for the live feed (no waypoint list)."""
        with self.lock:
            p = self.plan
            if not p:
                return None
            return {"ofp_id": p["ofp_id"], "callsign": p["callsign"], "origin": p["origin"]["icao"],
                    "destination": p["destination"]["icao"], "aircraft_icao": p["aircraft_icao"],
                    # For the departure and arrival times on the Live card.
                    "sched_out": p.get("sched_out"), "sched_in": p.get("sched_in"),
                    "est_block_s": p.get("est_block_s"), "est_air_s": p.get("est_air_s"),
                    "taxi_in_s": p.get("taxi_in_s"), "dest_utc_offset_h": p.get("dest_utc_offset_h")}

    def match_origin(self, lat: float, lon: float) -> dict | None:
        """The plan, if a flight starting here is departing from its origin."""
        with self.lock:
            p = self.plan
        o = p["origin"] if p else None
        if not o or o["lat"] is None:
            return None
        return p if haversine_nm(lat, lon, o["lat"], o["lon"]) <= ORIGIN_MATCH_NM else None

    def update_progress(self, t: Telemetry | None, airborne: bool) -> dict | None:
        with self.lock:
            p = self.plan
            if not p or t is None:
                self.last_progress = None
                return None
            o = p["origin"]
            if not airborne and o["lat"] is not None and haversine_nm(t.lat, t.lon, o["lat"], o["lon"]) <= ORIGIN_MATCH_NM:
                self.leg = 0  # back at the origin (e.g. flying the same plan again)
            prog = progress(p["fixes"], t.lat, t.lon, t.ground_speed_kt, t.timestamp, self.leg, airborne)
            if prog:
                self.leg = prog["leg"]
            self.last_progress = prog
            return prog
