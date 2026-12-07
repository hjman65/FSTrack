import socket
import struct
import threading
import time

import pytest

from fstrack.logbook import Logbook
from fstrack.sources import demo as demo_mod
from fstrack.sources.demo import DemoSource
from fstrack.sources.xplane import DATAREFS, XPlaneSource, decode_rref_reply, encode_rref_request
from fstrack.tracker import FlightTracker


def test_rref_request_layout():
    pkt = encode_rref_request(10, 3, "sim/flightmodel/position/latitude")
    assert len(pkt) == 413
    assert pkt[:5] == b"RREF\x00"
    assert struct.unpack_from("<ii", pkt, 5) == (10, 3)
    assert pkt[13:].rstrip(b"\x00") == b"sim/flightmodel/position/latitude"


def test_rref_reply_decode():
    pkt = b"RREF," + struct.pack("<if", 0, 47.5) + struct.pack("<if", 4, 163.0)
    assert decode_rref_reply(pkt) == {0: 47.5, 4: 163.0}
    assert decode_rref_reply(b"DATA*garbage") == {}


class FakeXPlane:
    """Answers RREF subscriptions the way X-Plane does, on a random local port."""

    VALUES = {
        "lat": 47.45, "lon": -122.31, "elev_m": 1000.0, "agl_m": 300.0, "heading": 370.0, "gs_ms": 100.0,
        "ias_kt": 180.0, "vs_fpm": -500.0, "pitch": 2.0, "bank": -5.0, "on_ground": 0.0, "paused": 0.0,
        "eng_running": 1.0, "icao0": ord("C"), "icao1": ord("1"), "icao2": ord("7"), "icao3": ord("2"),
    }

    def __init__(self):
        self.sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        self.sock.bind(("127.0.0.1", 0))
        self.sock.settimeout(0.2)
        self.port = self.sock.getsockname()[1]
        self.subs: dict[int, str] = {}
        self.stop = threading.Event()
        threading.Thread(target=self.run, daemon=True).start()

    def run(self):
        keys = {ref: key for key, ref in DATAREFS}
        while not self.stop.is_set():
            try:
                pkt, addr = self.sock.recvfrom(1024)
            except socket.timeout:
                continue
            _, freq, idx, ref = struct.unpack("<4sxii400s", pkt)
            ref = ref.rstrip(b"\x00").decode()
            if freq:
                self.subs[idx] = ref
            else:
                self.subs.pop(idx, None)
            body = b"".join(struct.pack("<if", i, self.VALUES.get(keys[r], 0.0)) for i, r in self.subs.items())
            self.sock.sendto(b"RREF," + body, addr)


def test_xplane_source_against_fake_sim():
    fake = FakeXPlane()
    src = XPlaneSource("127.0.0.1", fake.port, timeout=1.0)
    try:
        assert src.connect()
        t = None
        for _ in range(40):
            t = src.read() or t
            if t:
                break
            time.sleep(0.05)
        assert t is not None
        assert t.sim == "xplane"
        assert t.alt_ft == pytest.approx(3280.84, rel=1e-3)
        assert t.ground_speed_kt == pytest.approx(194.4, rel=1e-3)
        assert t.heading == pytest.approx(10.0)
        assert t.aircraft == "C172"
        assert not t.on_ground and t.engines_running
    finally:
        src.close()
        fake.stop.set()


def test_xplane_waits_for_aircraft_type():
    """Telemetry that arrives before the ICAO bytes must not start a flight with no aircraft."""
    src = XPlaneSource("127.0.0.1", 9, timeout=1.0)
    src.sock, src.last_rx = object(), time.time()  # pretend connected; _drain is stubbed below
    vals = {k: v for k, v in FakeXPlane.VALUES.items() if not k.startswith("icao")}
    src.values = dict(vals)
    src._drain = lambda: True
    assert src.read() is None
    src.values.update({f"icao{i}": v for i, v in enumerate([ord("C"), ord("1"), ord("7"), ord("2"), 0, 0, 0, 0])})
    assert src.read().aircraft == "C172"
    src.sock = None  # nothing real to close


def test_xplane_not_running():
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()  # nothing listening on this port now
    assert not XPlaneSource("127.0.0.1", port).connect()


def test_demo_flight_produces_a_complete_logbook_entry(monkeypatch):
    clock = [1_000_000.0]

    class FakeTime:
        @staticmethod
        def time():
            return clock[0]

    monkeypatch.setattr(demo_mod, "time", FakeTime)
    src = DemoSource(speed=1, loop=False)
    tracker = FlightTracker(Logbook(":memory:"))
    assert src.connect()
    events = []
    for _ in range(4 * 3600):  # up to 4 simulated hours, 1 sample per second
        clock[0] += 1
        events += tracker.update(src.read())
        if "block_on" in events:
            break
    assert [e.split(":")[0] for e in events] == ["block_off", "takeoff", "touchdown", "block_on"]
    [row] = tracker.logbook.list_flights()
    assert 100 < row["distance_nm"] < 140
    assert row["max_alt_ft"] == pytest.approx(9000, abs=50)
    assert -400 < row["landing_vs_fpm"] < 0
