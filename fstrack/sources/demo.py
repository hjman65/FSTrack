"""A fake simulator that flies a short scripted hop, for trying FSTrack without a sim.

Flies KSEA 16L -> KPDX 10R (about 115 NM) with taxi, takeoff, climb, cruise,
descent, landing and taxi-in. `speed` compresses time (default 10x).
"""

from __future__ import annotations

import time

from ..models import Telemetry, TrafficAircraft, bearing_deg, destination, haversine_nm
from .base import SimSource

ORIGIN = (47.4637, -122.3080, 433.0)  # KSEA 16L threshold, field elevation ft
RUNWAY_HDG = 179.0  # true
DEST = (45.5930, -122.6050, 31.0)  # KPDX 10R threshold area
DEST_RWY_HDG = 114.0  # true
CRUISE_FT = 9000.0
GLIDE_FT_PER_NM = 318.0  # 3 degree glidepath
FAF_NM = 8.0
FAF = destination(DEST[0], DEST[1], DEST_RWY_HDG + 180, FAF_NM)
FAF_ALT = DEST[2] + FAF_NM * GLIDE_FT_PER_NM

# Fake traffic orbiting around the route: (callsign, type, centre, radius nm, alt ft, kt, clockwise)
# and the airports its flight plan says it flies between (blank for none, like VFR traffic).
DEMO_TRAFFIC = [
    ("DAL412", "A321", (47.20, -122.35), 9.0, 7000.0, 250.0, True, "KSLC", "KSEA"),
    ("N172SP", "C172", (46.60, -122.50), 4.0, 3500.0, 110.0, False, "", ""),
    ("ASA889", "B39M", (45.95, -122.55), 12.0, 11000.0, 280.0, True, "KPDX", "KLAX"),
]


class DemoSource(SimSource):
    name = "demo"
    label = "Demo flight"

    def __init__(self, speed: float = 10.0, loop: bool = True):
        self.speed = speed
        self.loop = loop
        self._reset()

    def _reset(self) -> None:
        self.lat, self.lon = destination(ORIGIN[0], ORIGIN[1], RUNWAY_HDG + 180, 0.4)
        self.alt = ORIGIN[2]
        self.hdg = RUNWAY_HDG
        self.gs = 0.0
        self.vs = 0.0
        self.phase = "parked"
        self.phase_t = 0.0
        self.engines = True
        self.fuel = 7800.0  # kg
        self.last = None  # wall time of previous step
        self.touchdown_vs = -180.0
        self.touchdown_latch: float | None = None

    def connect(self) -> bool:
        self._reset()
        self.last = time.time()
        return True

    def close(self) -> None:
        self.last = None

    def traffic(self) -> list[TrafficAircraft] | None:
        if self.last is None:
            return None
        now = time.time()
        out = []
        for n, (callsign, typ, centre, radius, alt, kt, cw, dep, arr) in enumerate(DEMO_TRAFFIC):
            # Angle round the circle, in degrees: a full lap takes 2*pi*r/kt hours (sped up).
            deg = (now * self.speed * kt / 3600 / (6.2832 * radius) * 360) % 360
            deg = deg if cw else -deg
            lat, lon = destination(centre[0], centre[1], deg, radius)
            out.append(TrafficAircraft(
                id=f"demo-{n}", lat=lat, lon=lon, alt_ft=alt, heading=(deg + (90 if cw else -90)) % 360,
                ground_speed_kt=kt, vs_fpm=0.0, callsign=callsign, atc_id=callsign.split()[-1], type=typ,
                departure=dep, arrival=arr,
            ))
        return out

    # --- simple kinematic "flight model" ---------------------------------
    def _ground_elev(self) -> float:
        d_origin = haversine_nm(self.lat, self.lon, ORIGIN[0], ORIGIN[1])
        d_dest = haversine_nm(self.lat, self.lon, DEST[0], DEST[1])
        return ORIGIN[2] if d_origin < d_dest else DEST[2]

    def _step(self, dt: float) -> None:
        self.phase_t += dt
        dist_dest = haversine_nm(self.lat, self.lon, DEST[0], DEST[1])
        brg_dest = bearing_deg(self.lat, self.lon, DEST[0], DEST[1])
        p = self.phase

        if p == "parked":
            self.gs = 0.0
            if self.phase_t > 5:
                self._to("taxi")
        elif p == "taxi":
            self.gs = 15.0
            if self.phase_t > 60:
                self._to("roll")
        elif p == "roll":
            self.gs = min(160.0, self.gs + 4.0 * dt)
            if self.gs >= 150:
                self._to("climb")
        elif p == "climb":
            self.gs = min(280.0, self.gs + 2.0 * dt)
            self.vs = 2200.0
            self._turn_toward(brg_dest, dt)
            if self.alt >= CRUISE_FT:
                self.alt, self.vs = CRUISE_FT, 0.0
                self._to("cruise")
        elif p in ("cruise", "descent"):
            dist_faf = haversine_nm(self.lat, self.lon, FAF[0], FAF[1])
            self._turn_toward(bearing_deg(self.lat, self.lon, FAF[0], FAF[1]), dt)
            if p == "cruise" and dist_faf < (self.alt - FAF_ALT) / GLIDE_FT_PER_NM + 3:
                self._to("descent")
            if p == "descent":
                self.gs = max(180.0, self.gs - 1.0 * dt)
                target = FAF_ALT + max(0.0, dist_faf - 3) * GLIDE_FT_PER_NM
                self.vs = max(-1800.0, min(0.0, (target - self.alt) * 3))
            if dist_faf < 1.5:
                self._to("final")
        elif p == "final":
            self._turn_toward(brg_dest if dist_dest > 1.0 else DEST_RWY_HDG, dt)
            self.gs = max(140.0, self.gs - 1.5 * dt)
            glide_vs = -self.gs / 60.0 * GLIDE_FT_PER_NM  # descent rate that holds 3 degrees
            if dist_dest > 1.0:
                target = DEST[2] + dist_dest * GLIDE_FT_PER_NM
                self.vs = max(-1500.0, min(300.0, glide_vs + (target - self.alt) * 3))
            else:
                self.vs = glide_vs  # short final: committed to land
            if self.alt - DEST[2] < 30:
                self.vs = self.touchdown_vs
            if self.alt <= DEST[2] + 0.5:
                self.alt = DEST[2]
                self.touchdown_latch = self.touchdown_vs
                self._to("rollout")
        elif p == "rollout":
            self.vs = 0.0
            self.hdg = DEST_RWY_HDG
            self.gs = max(15.0, self.gs - 5.0 * dt)
            if self.gs <= 15.0:
                self._to("taxi_in")
        elif p == "taxi_in":
            self.gs = 12.0
            if self.phase_t > 45:
                self._to("shutdown")
        elif p == "shutdown":
            self.gs = 0.0
            if self.phase_t > 5:
                self.engines = False
            # Half a minute of real time at the gate, whatever the speed, to look at the landing
            # on the map before the next flight starts from Seattle.
            if self.phase_t > max(60, 30 * self.speed) and self.loop:
                self._reset()
                self.last = time.time()
                return

        if self.engines:  # ~2.4 t/h airborne, ~0.6 t/h on the ground
            self.fuel = max(0.0, self.fuel - (0.67 if p in ("climb", "cruise", "descent", "final") else 0.17) * dt)
        self.alt = max(self._ground_elev(), self.alt + self.vs * dt / 60.0)
        if self.gs > 0:
            self.lat, self.lon = destination(self.lat, self.lon, self.hdg, self.gs * dt / 3600.0)

    def _to(self, phase: str) -> None:
        self.phase, self.phase_t = phase, 0.0

    def _turn_toward(self, target: float, dt: float) -> None:
        diff = (target - self.hdg + 540) % 360 - 180
        self.hdg = (self.hdg + max(-3.0 * dt, min(3.0 * dt, diff))) % 360  # standard-rate turn
        self.bank = max(-25.0, min(25.0, diff))

    def read(self) -> Telemetry | None:
        if self.last is None:
            raise ConnectionError("not connected")
        now = time.time()
        elapsed = (now - self.last) * self.speed
        self.last = now
        self.bank = 0.0
        while elapsed > 0:  # integrate in small steps so fast-forward stays smooth
            dt = min(0.5, elapsed)
            self._step(dt)
            elapsed -= dt
        on_ground = self.phase in ("parked", "taxi", "roll", "rollout", "taxi_in", "shutdown")
        return Telemetry(
            sim="demo",
            timestamp=now,
            lat=self.lat,
            lon=self.lon,
            alt_ft=self.alt,
            agl_ft=0.0 if on_ground else self.alt - self._ground_elev(),
            heading=self.hdg,
            ground_speed_kt=self.gs,
            ias_kt=self.gs if not on_ground or self.gs > 30 else 0.0,
            vs_fpm=self.vs,
            pitch=8.0 if self.phase == "climb" else (2.0 if self.phase in ("descent", "final") else 0.0),
            bank=self.bank,
            on_ground=on_ground,
            paused=False,
            engines_running=self.engines,
            fuel_kg=round(self.fuel, 1),
            aircraft="B738",
            registration="N549AS",
            g_force=1.24 if self.phase == "rollout" and self.phase_t < 1.0 else 1.0,
            touchdown_vs_fpm=self.touchdown_latch,
        )

