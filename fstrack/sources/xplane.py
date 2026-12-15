"""X-Plane 12 (also works with 11) connector using the built-in UDP "RREF" dataref feed.

No plugin is needed: X-Plane listens for UDP on port 49000 by default. We ask it to
stream a list of datarefs at a fixed rate and decode the replies.
"""

from __future__ import annotations

import socket
import struct
import time

from ..models import Telemetry, TrafficAircraft
from .base import SimSource

M_TO_FT = 3.28084
MS_TO_KT = 1.943844
ICAO_BYTES = 8
TAIL_BYTES = 10  # the tail number (acf_tailnum): registrations are at most 10 characters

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
] + [(f"icao{i}", f"sim/aircraft/view/acf_ICAO[{i}]") for i in range(ICAO_BYTES)] + [
    (f"tail{i}", f"sim/aircraft/view/acf_tailnum[{i}]") for i in range(TAIL_BYTES)]

# The ICAO bytes are required too: a flight takes its aircraft type from its first
# telemetry, so reporting before they arrive would log the flight with no aircraft.
# (X-Plane sends them even when blank, as zeros.)
REQUIRED = [k for k, _ in DATAREFS if k != "fuel_kg" and not k.startswith("tail")]

# Other aircraft, from X-Plane's TCAS target list (X-Plane 11.50+). AI traffic and plugins
# that inject traffic through the TCAS API (e.g. SayIntentions) all show up here.
# Slot 0 is the user's aircraft. Character fields are 8 bytes per target.
TRAFFIC_TARGETS = 24
TRAFFIC_HZ = 2
TCAS = "sim/cockpit2/tcas"
TRAFFIC_REFS: list[tuple[str, str]] = [("tcas_n", f"{TCAS}/indicators/tcas_num_acf")]
for _i in range(1, TRAFFIC_TARGETS + 1):
    TRAFFIC_REFS += [
        (f"t{_i}_lat", f"{TCAS}/targets/position/lat[{_i}]"),
        (f"t{_i}_lon", f"{TCAS}/targets/position/lon[{_i}]"),
        (f"t{_i}_ele", f"{TCAS}/targets/position/ele[{_i}]"),  # metres MSL
        (f"t{_i}_psi", f"{TCAS}/targets/position/psi[{_i}]"),
        (f"t{_i}_wow", f"{TCAS}/targets/position/weight_on_wheels[{_i}]"),
        (f"t{_i}_modes", f"{TCAS}/targets/modeS_id[{_i}]"),
    ]
    TRAFFIC_REFS += [(f"t{_i}_fid{k}", f"{TCAS}/targets/flight_id[{_i * 8 + k}]") for k in range(8)]
    TRAFFIC_REFS += [(f"t{_i}_typ{k}", f"{TCAS}/targets/icao_type[{_i * 8 + k}]") for k in range(4)]
# For the landing rate: streamed fast, and checked packet by packet, so the frame the gear first
# carries weight is caught. X-Plane has no touchdown value of its own.
TOUCHDOWN_HZ = 50
TOUCHDOWN_REFS: list[tuple[str, str]] = [
    ("td_vy", "sim/flightmodel/position/local_vy"),  # m/s, up positive
    ("td_gear_n", "sim/flightmodel/forces/fnrml_gear"),  # newtons the gear carries
    ("td_g", "sim/flightmodel/forces/g_nrml"),
]
# Every dataref we subscribe to; the list index is the RREF index X-Plane echoes back.
ALL_REFS = DATAREFS + TRAFFIC_REFS + TOUCHDOWN_REFS
TD_START = len(DATAREFS) + len(TRAFFIC_REFS)
MS_TO_FPM = 196.850394
GEAR_LOADED_N = 1.0


class TouchdownWatch:
    """Catches the sink rate at the frame the gear first carries weight, and the peak G between reads."""

    def __init__(self):
        self.loaded: bool | None = None
        self.last_vy: float | None = None
        self.touchdown_fpm: float | None = None
        self.peak_g: float | None = None

    def frame(self, vy: float | None, gear_n: float | None, g: float | None) -> None:
        if g is not None:
            self.peak_g = g if self.peak_g is None else max(self.peak_g, g)
        if gear_n is not None:
            loaded = gear_n > GEAR_LOADED_N
            if loaded and self.loaded is False:
                sink = min(v for v in (vy, self.last_vy, 0.0) if v is not None)
                self.touchdown_fpm = round(sink * MS_TO_FPM, 1)
            self.loaded = loaded
        if vy is not None:
            self.last_vy = vy

    def take_peak_g(self) -> float | None:
        g, self.peak_g = self.peak_g, None
        return g


def _chars(v: dict[str, float], prefix: str, n: int) -> str:
    out = ""
    for k in range(n):
        c = int(v.get(f"{prefix}{k}", 0))
        if not 32 <= c < 127:
            break
        out += chr(c)
    return out.strip()


def values_to_traffic(v: dict[str, float]) -> list[TrafficAircraft]:
    count = int(v.get("tcas_n", 0))  # targets in use, including the user at slot 0
    out = []
    for i in range(1, min(count, TRAFFIC_TARGETS + 1)):
        lat, lon = v.get(f"t{i}_lat"), v.get(f"t{i}_lon")
        if lat is None or lon is None or (lat == 0 and lon == 0):
            continue
        modes = int(v.get(f"t{i}_modes", 0))
        flight_id = _chars(v, f"t{i}_fid", 8)
        out.append(TrafficAircraft(
            id=f"xp-{modes:06x}" if modes else f"xp-slot{i}",
            lat=lat,
            lon=lon,
            alt_ft=v.get(f"t{i}_ele", 0.0) * M_TO_FT,
            heading=v.get(f"t{i}_psi", 0.0) % 360,
            on_ground=v.get(f"t{i}_wow", 0.0) >= 0.5,
            callsign=flight_id,
            atc_id=flight_id,
            type=_chars(v, f"t{i}_typ", 4),
        ))
    return out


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


def values_to_telemetry(v: dict[str, float], now: float, g_force: float | None = None,
                        touchdown_vs_fpm: float | None = None) -> Telemetry:
    icao = "".join(chr(int(v.get(f"icao{i}", 0))) for i in range(ICAO_BYTES))
    icao = icao.split("\x00", 1)[0].strip()
    tail = "".join(chr(int(v.get(f"tail{i}", 0))) for i in range(TAIL_BYTES))
    tail = tail.split("\x00", 1)[0].strip().upper()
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
        registration=tail,
        g_force=g_force,
        touchdown_vs_fpm=touchdown_vs_fpm,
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
        self.touchdown = TouchdownWatch()

    def _subscribe(self, freq: int, start: int = 0, end: int = len(DATAREFS)) -> None:
        assert self.sock is not None
        for idx in range(start, end):
            self.sock.sendto(encode_rref_request(freq, idx, ALL_REFS[idx][1]), self.addr)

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
            frame: dict[str, float] = {}
            for idx, val in decode_rref_reply(packet).items():
                if 0 <= idx < len(ALL_REFS):
                    self.values[ALL_REFS[idx][0]] = val
                    if idx >= TD_START:
                        frame[ALL_REFS[idx][0]] = val
                    got = True
            if frame:
                self.touchdown.frame(frame.get("td_vy"), frame.get("td_gear_n"), frame.get("td_g"))

    def connect(self) -> bool:
        self.close()
        try:
            self.sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
            self.sock.bind(("0.0.0.0", 0))
            self.sock.setblocking(False)
            self._subscribe(self.rate_hz)
            self._subscribe(TOUCHDOWN_HZ, TD_START, len(ALL_REFS))
        except OSError:
            self.close()
            return False
        deadline = time.time() + 1.5
        while time.time() < deadline:
            if self._drain() and "lat" in self.values:
                self.last_rx = time.time()
                # Only once X-Plane answers: no point sending hundreds of requests to nobody.
                try:
                    self._subscribe(TRAFFIC_HZ, len(DATAREFS), TD_START)
                except OSError:
                    pass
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
        return values_to_telemetry(self.values, now, self.touchdown.take_peak_g(), self.touchdown.touchdown_fpm)

    def traffic(self) -> list[TrafficAircraft] | None:
        return values_to_traffic(self.values) if self.sock is not None else None

    def close(self) -> None:
        if self.sock is not None:
            try:
                self._subscribe(0, 0, len(ALL_REFS))
            except OSError:
                pass
            self.sock.close()
        self.sock = None
        self.values = {}
        self.touchdown = TouchdownWatch()
