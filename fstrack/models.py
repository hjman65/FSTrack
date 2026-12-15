"""Shared data types and geo helpers."""

from __future__ import annotations

import math
from dataclasses import asdict, dataclass

EARTH_RADIUS_NM = 3440.065
LB_PER_KG = 2.20462


@dataclass
class Telemetry:
    """One snapshot of aircraft state, normalised to the same units for every sim."""

    sim: str  # "msfs", "xplane" or "demo"
    timestamp: float  # unix seconds (wall clock when sampled)
    lat: float  # degrees
    lon: float  # degrees
    alt_ft: float  # MSL altitude, feet
    agl_ft: float  # height above ground, feet
    heading: float  # true heading, degrees 0..360
    ground_speed_kt: float
    ias_kt: float
    vs_fpm: float
    pitch: float = 0.0  # degrees, nose up positive
    bank: float = 0.0  # degrees, right wing down positive
    on_ground: bool = False
    paused: bool = False
    engines_running: bool | None = None  # None when the sim does not report it
    fuel_kg: float | None = None  # total fuel on board, None when unknown
    aircraft: str = ""
    # The aircraft's registration (tail number), as the livery or the sim's settings give it.
    registration: str = ""
    # Highest normal load factor (G) since the previous sample, or the current one when the
    # source can't see between samples. None when the sim doesn't report it.
    g_force: float | None = None
    # Sink rate (fpm, negative) at the moment the wheels last touched, as caught by the sim or
    # the source at the instant of contact. It stays put until the next touchdown. None if unknown.
    touchdown_vs_fpm: float | None = None

    def to_dict(self) -> dict:
        return asdict(self)


@dataclass
class TrafficAircraft:
    """Another aircraft in the sim (AI, multiplayer or injected traffic such as SayIntentions)."""

    id: str  # stable while the aircraft exists in the sim
    lat: float
    lon: float
    alt_ft: float
    heading: float  # true, degrees
    ground_speed_kt: float | None = None
    vs_fpm: float | None = None
    on_ground: bool = False
    callsign: str = ""  # what the sim shows: airline + flight number, else the ATC ID
    atc_id: str = ""  # tail number / ATC ID
    type: str = ""  # ICAO type, e.g. B738
    title: str = ""  # MSFS model title
    departure: str = ""  # flight plan airports (ICAO), when the sim knows them
    arrival: str = ""

    def to_dict(self) -> dict:
        d = asdict(self)
        d["alt_ft"] = round(self.alt_ft)
        d["heading"] = round(self.heading % 360, 1)
        d["lat"], d["lon"] = round(self.lat, 5), round(self.lon, 5)
        return d


def haversine_nm(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp = p2 - p1
    dl = math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * EARTH_RADIUS_NM * math.asin(min(1.0, math.sqrt(a)))


def bearing_deg(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dl = math.radians(lon2 - lon1)
    x = math.sin(dl) * math.cos(p2)
    y = math.cos(p1) * math.sin(p2) - math.sin(p1) * math.cos(p2) * math.cos(dl)
    return (math.degrees(math.atan2(x, y)) + 360) % 360


def destination(lat: float, lon: float, bearing: float, dist_nm: float) -> tuple[float, float]:
    """Point reached from (lat, lon) travelling dist_nm on the given true bearing."""
    d = dist_nm / EARTH_RADIUS_NM
    b = math.radians(bearing)
    p1, l1 = math.radians(lat), math.radians(lon)
    p2 = math.asin(math.sin(p1) * math.cos(d) + math.cos(p1) * math.sin(d) * math.cos(b))
    l2 = l1 + math.atan2(math.sin(b) * math.sin(d) * math.cos(p1), math.cos(d) - math.sin(p1) * math.sin(p2))
    return math.degrees(p2), (math.degrees(l2) + 540) % 360 - 180
