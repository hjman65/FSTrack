"""Microsoft Flight Simulator 2020 / 2024 connector using SimConnect.

Uses the Python-SimConnect package (Windows only), which bundles SimConnect.dll.
Every variable is requested with explicit units so no unit conversions are guessed.
"""

from __future__ import annotations

import logging
import time

from ..models import Telemetry, TrafficAircraft
from .base import SimSource
from .msfs_traffic import MSFSTraffic

log = logging.getLogger(__name__)

try:  # The package loads a Windows DLL at import time, so this fails elsewhere.
    from SimConnect import SimConnect
    from SimConnect.RequestList import Request

    AVAILABLE = True
except Exception:  # noqa: BLE001
    SimConnect = None  # type: ignore[assignment]
    Request = None  # type: ignore[assignment]
    AVAILABLE = False

# key -> (simvar, units)
SIMVARS: dict[str, tuple[bytes, bytes]] = {
    "lat": (b"PLANE LATITUDE", b"Degrees"),
    "lon": (b"PLANE LONGITUDE", b"Degrees"),
    "alt_ft": (b"PLANE ALTITUDE", b"Feet"),
    "agl_ft": (b"PLANE ALT ABOVE GROUND", b"Feet"),
    "heading": (b"PLANE HEADING DEGREES TRUE", b"Degrees"),
    "gs_kt": (b"GROUND VELOCITY", b"Knots"),
    "ias_kt": (b"AIRSPEED INDICATED", b"Knots"),
    "vs_fpm": (b"VERTICAL SPEED", b"Feet per minute"),
    "pitch": (b"PLANE PITCH DEGREES", b"Degrees"),
    "bank": (b"PLANE BANK DEGREES", b"Degrees"),
    "on_ground": (b"SIM ON GROUND", b"Bool"),
    "eng_running": (b"GENERAL ENG COMBUSTION:1", b"Bool"),
    "fuel_kg": (b"FUEL TOTAL QUANTITY WEIGHT", b"Kilograms"),
    # Set by the sim at the instant of contact and held until the next touchdown.
    "td_vs": (b"PLANE TOUCHDOWN NORMAL VELOCITY", b"Feet per minute"),
    "g": (b"G FORCE", b"GForce"),
}
# Read these every poll rather than from the cache: the touchdown G peak only lasts a moment.
FAST = {"g": 0, "on_ground": 0}
STRING_VARS: dict[str, tuple[bytes, bytes]] = {
    "atc_model": (b"ATC MODEL", b"String"),
    "title": (b"TITLE", b"String"),
}
REQUIRED = ("lat", "lon", "alt_ft", "gs_kt", "on_ground")
NO_DATA_TIMEOUT_S = 15.0  # MSFS hitches for seconds when loading scenery: don't call that gone


class MSFSSource(SimSource):
    name = "msfs"
    label = "MSFS 2020/2024"

    def __init__(self, cache_ms: int = 200):
        self.cache_ms = cache_ms
        self.sm = None
        self.requests: dict[str, object] = {}
        self.aircraft = ""
        self.registration = ""
        self.failed_reads = 0
        self.no_data_since: float | None = None
        self.traffic_reader: MSFSTraffic | None = None

    def connect(self) -> bool:
        if not AVAILABLE:
            return False
        self.close()
        try:
            self.sm = SimConnect()
        except Exception as exc:  # noqa: BLE001 - raised when MSFS is not running
            log.debug("SimConnect connect failed: %s", exc)
            self.sm = None
            return False
        self.requests = {k: Request(d, self.sm, _time=FAST.get(k, self.cache_ms)) for k, d in SIMVARS.items()}
        self.aircraft = self._read_aircraft()
        self.registration = self._read_registration()
        self.failed_reads = 0
        self.no_data_since: float | None = None
        try:
            self.traffic_reader = MSFSTraffic(self.sm)
        except Exception as exc:  # noqa: BLE001 - traffic is optional; tracking must still work
            log.warning("MSFS traffic unavailable: %s", exc)
            self.traffic_reader = None
        return True

    def traffic(self) -> list[TrafficAircraft] | None:
        if self.traffic_reader is None:
            return None
        try:
            return self.traffic_reader.poll()
        except Exception as exc:  # noqa: BLE001
            log.warning("MSFS traffic stopped: %s", exc)
            self.traffic_reader = None
            return None

    def _read_aircraft(self) -> str:
        for key, deff in STRING_VARS.items():
            try:
                raw = Request(deff, self.sm, _time=60_000).value
            except Exception:  # noqa: BLE001
                continue
            if isinstance(raw, bytes):
                raw = raw.decode("utf-8", "ignore")
            raw = (raw or "").strip("\x00 ").strip()
            # MSFS often returns a localisation key such as "TT:ATCCOM.AC_MODEL_B738.0.text".
            if key == "atc_model" and raw.startswith("TT:"):
                raw = raw.split("AC_MODEL_", 1)[-1].split(".", 1)[0] if "AC_MODEL_" in raw else ""
            if raw:
                return raw
        return ""

    def _read_registration(self) -> str:
        """The tail number: MSFS's ATC ID, which each livery sets (aircraft.cfg atc_id)."""
        try:
            raw = Request((b"ATC ID", b"String"), self.sm, _time=60_000).value
        except Exception:  # noqa: BLE001 - optional
            return ""
        if isinstance(raw, bytes):
            raw = raw.decode("utf-8", "ignore")
        raw = (raw or "").strip("\x00 ").strip()
        return "" if raw.startswith("TT:") else raw.upper()

    def read(self) -> Telemetry | None:
        if self.sm is None:
            raise ConnectionError("not connected")
        if getattr(self.sm, "quit", 0):
            raise ConnectionError("MSFS closed")
        v: dict[str, float] = {}
        try:
            for key, req in self.requests.items():
                val = req.value  # type: ignore[attr-defined]
                if val is not None:
                    v[key] = float(val)
        except OSError as exc:
            raise ConnectionError(f"SimConnect error: {exc}") from exc
        if not all(k in v for k in REQUIRED):
            self.failed_reads += 1
            if self.no_data_since is None:
                self.no_data_since = time.monotonic()
            elif time.monotonic() - self.no_data_since > NO_DATA_TIMEOUT_S:
                raise ConnectionError("MSFS stopped answering")
            return None
        self.failed_reads = 0
        self.no_data_since = None
        return Telemetry(
            sim="msfs",
            timestamp=time.time(),
            lat=v["lat"],
            lon=v["lon"],
            alt_ft=v["alt_ft"],
            agl_ft=v.get("agl_ft", 0.0),
            heading=v.get("heading", 0.0) % 360,
            ground_speed_kt=v["gs_kt"],
            ias_kt=v.get("ias_kt", 0.0),
            vs_fpm=v.get("vs_fpm", 0.0),
            # SimConnect reports pitch positive nose-down and bank positive left-wing-down.
            pitch=-v.get("pitch", 0.0),
            bank=-v.get("bank", 0.0),
            on_ground=v["on_ground"] >= 0.5,
            paused=False,
            engines_running=(v["eng_running"] >= 0.5) if "eng_running" in v else None,
            fuel_kg=v.get("fuel_kg"),
            aircraft=self.aircraft,
            registration=self.registration,
            g_force=v.get("g"),
            # 0 until the first touchdown of the session; the sign varies, so make it a sink rate.
            touchdown_vs_fpm=-abs(v["td_vs"]) if v.get("td_vs") else None,
        )

    def close(self) -> None:
        if self.sm is not None:
            try:
                self.sm.exit()
            except Exception:  # noqa: BLE001
                pass
        self.sm = None
        self.requests = {}
        self.traffic_reader = None
