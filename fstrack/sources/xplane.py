"""X-Plane 12 (also works with 11) connector using the built-in UDP "RREF" dataref feed.

No plugin is needed: X-Plane listens for UDP on port 49000 by default. We ask it to
stream a list of datarefs at a fixed rate and decode the replies.
"""

from __future__ import annotations

import socket
import struct
import time

from ..models import Telemetry
from .base import SimSource

M_TO_FT = 3.28084
MS_TO_KT = 1.943844
ICAO_BYTES = 8

# (key, dataref). Order defines the RREF index we ask X-Plane to echo back.
DATAREFS: list[tuple[str, str]] = [
    ("lat", "sim/flightmodel/position/latitude"),
    ("lon", "sim/flightmodel/position/longitude"),
    ("elev_m", "sim/flightmodel/position/elevation"),
    ("agl_m", "sim/flightmodel/position/y_agl"),
    ("heading", "sim/flightmodel/position/true_psi"),
    ("gs_ms", "sim/flightmodel/position/groundspeed"),
    ("ias_kt", "sim/flightmodel/position/indicated_airspeed"),
    ("vs_fpm", "sim/flightmodel/position/vh_ind_fpm"),
    ("pitch", "sim/flightmodel/position/theta"),
    ("bank", "sim/flightmodel/position/phi"),
    ("on_ground", "sim/flightmodel/failures/onground_any"),
    ("paused", "sim/time/paused"),
    ("eng_running", "sim/flightmodel/engine/ENGN_running[0]"),
    ("fuel_kg", "sim/flightmodel/weight/m_fuel_total"),
] + [(f"icao{i}", f"sim/aircraft/view/acf_ICAO[{i}]") for i in range(ICAO_BYTES)]

# The ICAO bytes are required too: a flight takes its aircraft type from its first
# telemetry, so reporting before they arrive would log the flight with no aircraft.
# (X-Plane sends them even when blank, as zeros.)
REQUIRED = [k for k, _ in DATAREFS if k != "fuel_kg"]


def encode_rref_request(freq_hz: int, index: int, dataref: str) -> bytes:
    """Build a 413-byte RREF subscription packet. freq_hz=0 unsubscribes."""
    return struct.pack("<4sxii400s", b"RREF", freq_hz, index, dataref.encode("ascii"))


def decode_rref_reply(packet: bytes) -> dict[int, float]:
    """Parse an RREF reply into {index: value}. Returns {} for anything else."""
    if len(packet) < 5 or packet[:4] != b"RREF":
        return {}
    body = packet[5:]
    out: dict[int, float] = {}
    for off in range(0, len(body) - 7, 8):
        idx, val = struct.unpack_from("<if", body, off)
        out[idx] = val
    return out


def values_to_telemetry(v: dict[str, float], now: float) -> Telemetry:
    icao = "".join(chr(int(v.get(f"icao{i}", 0))) for i in range(ICAO_BYTES))
    icao = icao.split("\x00", 1)[0].strip()
    return Telemetry(
        sim="xplane",
        timestamp=now,
        lat=v["lat"],
        lon=v["lon"],
        alt_ft=v["elev_m"] * M_TO_FT,
        agl_ft=v["agl_m"] * M_TO_FT,
        heading=v["heading"] % 360,
        ground_speed_kt=v["gs_ms"] * MS_TO_KT,
        ias_kt=v["ias_kt"],
        vs_fpm=v["vs_fpm"],
        pitch=v["pitch"],
        bank=v["bank"],
        on_ground=v["on_ground"] >= 0.5,
        paused=v["paused"] >= 0.5,
        engines_running=v["eng_running"] >= 0.5,
        fuel_kg=v.get("fuel_kg"),
        aircraft=icao,
    )


class XPlaneSource(SimSource):
    name = "xplane"
    label = "X-Plane 12"

    def __init__(self, host: str = "127.0.0.1", port: int = 49000, rate_hz: int = 10, timeout: float = 5.0):
        self.addr = (host, port)
        self.rate_hz = rate_hz
        self.timeout = timeout
        self.sock: socket.socket | None = None
        self.values: dict[str, float] = {}
        self.last_rx = 0.0

    def _subscribe(self, freq: int) -> None:
        assert self.sock is not None
        for idx, (_, ref) in enumerate(DATAREFS):
            self.sock.sendto(encode_rref_request(freq, idx, ref), self.addr)

    def _drain(self) -> bool:
        """Read every waiting packet. Returns True if any RREF data arrived."""
        assert self.sock is not None
        got = False
        while True:
            try:
                packet, _ = self.sock.recvfrom(8192)
            except (BlockingIOError, socket.timeout):
                return got
            except ConnectionResetError:
                # Windows reports ICMP "port unreachable" this way when X-Plane is not running.
                return got
            for idx, val in decode_rref_reply(packet).items():
                if 0 <= idx < len(DATAREFS):
                    self.values[DATAREFS[idx][0]] = val
                    got = True

    def connect(self) -> bool:
        self.close()
        try:
            self.sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
            self.sock.bind(("0.0.0.0", 0))
            self.sock.setblocking(False)
            self._subscribe(self.rate_hz)
        except OSError:
            self.close()
            return False
        deadline = time.time() + 1.5
        while time.time() < deadline:
            if self._drain() and "lat" in self.values:
                self.last_rx = time.time()
                return True
            time.sleep(0.05)
        self.close()
        return False

    def read(self) -> Telemetry | None:
        if self.sock is None:
            raise ConnectionError("not connected")
        now = time.time()
        if self._drain():
            self.last_rx = now
        elif now - self.last_rx > self.timeout:
            raise ConnectionError("X-Plane stopped sending data")
        else:
            return None
        if not all(k in self.values for k in REQUIRED):
            return None
        return values_to_telemetry(self.values, now)

    def close(self) -> None:
        if self.sock is not None:
            try:
                self._subscribe(0)
            except OSError:
                pass
            self.sock.close()
        self.sock = None
        self.values = {}
