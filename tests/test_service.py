"""The reader thread: a sim that stops answering for a moment keeps its flight."""

import time
from dataclasses import replace

from fstrack import service as service_mod
from fstrack.logbook import Logbook
from fstrack.models import Telemetry, destination
from fstrack.service import TrackerService
from fstrack.sources.base import SimSource
from fstrack.tracker import FlightTracker


class FreezingSim(SimSource):
    """Flies along, then stops answering once (like a freeze), then carries on."""

    name = "fake"
    label = "Fake sim"

    def __init__(self):
        self.t = Telemetry(sim="fake", timestamp=time.time(), lat=47.45, lon=-122.31, alt_ft=5000, agl_ft=4600,
                           heading=180, ground_speed_kt=250, ias_kt=250, vs_fpm=0, on_ground=False,
                           engines_running=True, aircraft="B738")
        self.reads = 0
        self.froze = False

    def connect(self):
        return True

    def read(self):
        self.reads += 1
        if self.reads == 20 and not self.froze:
            self.froze = True
            raise ConnectionError("stopped sending data")
        now = time.time()
        lat, lon = destination(self.t.lat, self.t.lon, 180, 250 * (now - self.t.timestamp) / 3600)
        self.t = replace(self.t, timestamp=now, lat=lat, lon=lon)
        return self.t

    def close(self):
        pass


def test_freeze_keeps_the_flight(monkeypatch):
    monkeypatch.setattr(service_mod, "POLL_INTERVAL_S", 0.01)
    monkeypatch.setattr(service_mod, "RETRY_INTERVAL_S", 0.05)
    tracker = FlightTracker(Logbook(":memory:"))
    sim = FreezingSim()
    svc = TrackerService([sim], tracker)
    svc.start()
    try:
        deadline = time.time() + 5
        while sim.reads < 40 and time.time() < deadline:
            time.sleep(0.02)
        assert sim.froze and sim.reads >= 40
        flights = tracker.logbook.list_flights()
        assert len(flights) == 1 and flights[0]["status"] == "active"
        assert tracker.flight_id == flights[0]["id"]
        assert not any(e["event"].startswith(("incomplete", "started_airborne")) for e in list(svc.events)[1:])
    finally:
        svc.stop()
    # Closing FSTrack (to update it, say) leaves the flight open to carry on after.
    assert tracker.logbook.list_flights()[0]["status"] == "active"
