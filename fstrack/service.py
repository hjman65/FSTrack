"""Background thread that finds a running sim, reads it, and feeds the tracker."""

from __future__ import annotations

import logging
import threading
import time
from collections import deque

from .models import Telemetry, haversine_nm
from .plan import PlanManager
from .sources import SimSource
from .tracker import FlightTracker
from .trails import Trails

log = logging.getLogger(__name__)

POLL_INTERVAL_S = 0.1
RETRY_INTERVAL_S = 3.0
TRAFFIC_INTERVAL_S = 1.0
TRAFFIC_RANGE_NM = 120.0
TRAFFIC_MAX = 150


class TrackerService:
    def __init__(self, sources: list[SimSource], tracker: FlightTracker, plans: PlanManager | None = None):
        self.sources = sources
        self.tracker = tracker
        self.plans = plans
        self.lock = threading.Lock()
        self.latest: Telemetry | None = None
        self.source: SimSource | None = None
        self.events: deque[dict] = deque(maxlen=50)
        self.traffic: list[dict] = []
        self.trails = Trails(min_nm=0.02)  # sim traffic, read every second; ~40 m keeps taxi turns
        self.event_seq = 0
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None

    def start(self) -> None:
        self._thread = threading.Thread(target=self._run, name="sim-reader", daemon=True)
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()
        if self._thread:
            self._thread.join(timeout=5)
        with self.lock:
            if self.tracker.suspended_at is not None:  # closing while waiting for the sim to come back
                self._emit(self.tracker.shutdown(), None)

    def _telemetry(self) -> dict | None:
        """The latest telemetry, with the aircraft as it's in the hangar (see Hangar.resolve)."""
        if self.latest is None:
            return None
        aircraft, registration = self.tracker.hangar.resolve(self.latest.aircraft, self.latest.registration)
        return {**self.latest.to_dict(), "aircraft": aircraft, "registration": registration}

    def snapshot(self) -> dict:
        with self.lock:
            return {
                "connected": self.source is not None,
                "sim": self.source.label if self.source else None,
                "searching": [s.label for s in self.sources],
                "telemetry": self._telemetry(),
                "flight": self.tracker.status(),
                "plan": self.plans.summary() if self.plans else None,
                "progress": self.plans.last_progress if self.plans else None,
                "events": list(self.events),
                "traffic": self.traffic,
            }

    def _emit(self, events: list[str], t: Telemetry | None) -> None:
        for e in events:
            self.event_seq += 1
            self.events.append({"seq": self.event_seq, "event": e, "t": t.timestamp if t else time.time()})
            log.info("event: %s", e)

    def _run(self) -> None:
        while not self._stop.is_set():
            for src in self.sources:
                if self._stop.is_set():
                    break
                with self.lock:
                    self._emit(self.tracker.expire(time.time()), None)
                if src.connect():
                    log.info("Connected to %s", src.label)
                    self._read_loop(src)
            self._stop.wait(RETRY_INTERVAL_S)

    def _update_traffic(self, src: SimSource) -> None:
        """Other aircraft near the user, nearest first."""
        try:
            found = src.traffic() or []
        except Exception:  # noqa: BLE001 - traffic is optional; never drop the sim connection for it
            log.exception("Reading traffic from %s failed", src.label)
            found = []
        now = time.time()
        self.trails.update((a.id, a.lat, a.lon, now, a.on_ground, a.heading, a.ground_speed_kt, a.alt_ft)
                           for a in found)
        with self.lock:
            me = self.latest
        if me is not None:
            ranked = sorted(((haversine_nm(me.lat, me.lon, a.lat, a.lon), a) for a in found), key=lambda x: x[0])
            near = [a.to_dict() for d, a in ranked if d <= TRAFFIC_RANGE_NM][:TRAFFIC_MAX]
        else:
            near = [a.to_dict() for a in found[:TRAFFIC_MAX]]
        with self.lock:
            self.traffic = near

    def _read_loop(self, src: SimSource) -> None:
        with self.lock:
            self.source = src
        next_traffic = 0.0
        try:
            while not self._stop.is_set():
                try:
                    t = src.read()
                except ConnectionError as exc:
                    log.info("Lost %s: %s", src.label, exc)
                    break
                if t is not None:
                    with self.lock:
                        events = self.tracker.update(t)
                        self.latest = t
                        if self.plans:
                            self.plans.update_progress(t, airborne=self.tracker.phase == "airborne")
                        self._emit(events, t)
                if time.monotonic() >= next_traffic:
                    next_traffic = time.monotonic() + TRAFFIC_INTERVAL_S
                    self._update_traffic(src)
                self._stop.wait(POLL_INTERVAL_S)
        finally:
            src.close()
            with self.lock:
                # Neither FSTrack closing (an update) nor the sim going quiet ends the flight: it's
                # left open and carries on, with its line, when both are back.
                if self._stop.is_set():
                    self._emit(self.tracker.shutdown(), self.latest)
                else:
                    self._emit(self.tracker.suspend(time.time()), self.latest)
                self.source = None
                self.latest = None
                self.traffic = []
                if self.plans:
                    self.plans.update_progress(None, airborne=False)
