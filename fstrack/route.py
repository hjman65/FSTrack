"""Where is the aircraft along its planned route?"""

from __future__ import annotations

import math

from .models import EARTH_RADIUS_NM, haversine_nm

OFF_ROUTE_NM = 5.0  # cross-track distance that counts as off route
TERMINAL_NM = 15.0  # near the airports radar vectors are normal, so don't flag them there
MIN_GS_FOR_ETA = 50.0


def _vec(lat: float, lon: float) -> tuple[float, float, float]:
    p, q = math.radians(lat), math.radians(lon)
    return math.cos(p) * math.cos(q), math.cos(p) * math.sin(q), math.sin(p)


def _dot(u: tuple, v: tuple) -> float:
    return sum(x * y for x, y in zip(u, v))


def _cross(u: tuple, v: tuple) -> tuple[float, float, float]:
    return u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]


def _project(lat: float, lon: float, a: dict, b: dict) -> tuple[float, float]:
    """Project the aircraft onto the great circle leg a->b (also right over the date line, and on
    ocean legs hundreds of miles long).

    Returns (fraction along the leg clamped to 0..1, distance from the leg NM).
    """
    p, u, v = _vec(lat, lon), _vec(a["lat"], a["lon"]), _vec(b["lat"], b["lon"])
    n = _cross(u, v)
    size = math.sqrt(_dot(n, n))
    if size < 1e-9:  # both ends in the same place
        return 0.0, haversine_nm(lat, lon, a["lat"], a["lon"])
    n = tuple(x / size for x in n)
    t = math.atan2(_dot(p, _cross(n, u)), _dot(p, u)) / math.atan2(size, _dot(u, v))
    if t <= 0 or t >= 1:  # beside neither: how far from the nearer end
        da, db = (haversine_nm(lat, lon, e["lat"], e["lon"]) for e in (a, b))
        return (0.0, da) if da < db else (1.0, db)
    return t, abs(math.asin(max(-1.0, min(1.0, _dot(p, n))))) * EARTH_RADIUS_NM


def progress(fixes: list[dict], lat: float, lon: float, gs_kt: float, now: float,
             start_leg: int | None = 0, airborne: bool = True) -> dict | None:
    """Progress along `fixes` (each with lat, lon, cum_nm).

    start_leg lets callers keep moving forward along the route, so a route that
    doubles back on itself doesn't make the aircraft jump backwards. None: not known yet
    (FSTrack was started, or the plan loaded, mid-flight), so any leg will do.
    """
    if len(fixes) < 2:
        return None
    best = None
    for i in range(max(0, (start_leg or 0) - 1), len(fixes) - 1):
        t, xtk = _project(lat, lon, fixes[i], fixes[i + 1])
        if best is None or xtk < best[2] - 0.01:
            best = (i, t, xtk)
    # Well away from the route (vectors, a shortcut, a hold, flying your own way) the nearest leg
    # can be anywhere: stay on the current one rather than jumping ahead to it, so progress
    # carries on from where you left the route once you're back on it.
    if start_leg is not None and best[0] > start_leg + 1 and best[2] > OFF_ROUTE_NM and start_leg < len(fixes) - 1:
        t, xtk = _project(lat, lon, fixes[start_leg], fixes[start_leg + 1])
        best = (start_leg, t, xtk)
    leg, t, xtk = best
    a, b = fixes[leg], fixes[leg + 1]
    along = a["cum_nm"] + t * (b["cum_nm"] - a["cum_nm"])
    total = fixes[-1]["cum_nm"]
    to_go = max(0.0, total - along)
    to_next = haversine_nm(lat, lon, b["lat"], b["lon"])

    def eta(dist: float) -> float | None:
        return now + dist / gs_kt * 3600 if gs_kt >= MIN_GS_FOR_ETA else None

    tod = next((f for f in fixes if f["ident"] == "TOD"), None)
    tod_nm = tod["cum_nm"] - along if tod else None
    near_airport = along < TERMINAL_NM or to_go < TERMINAL_NM
    return {
        "leg": leg,
        "along_nm": round(along, 1),
        "total_nm": round(total, 1),
        "to_go_nm": round(to_go, 1),
        "xtk_nm": round(xtk, 1),
        "off_route": airborne and not near_airport and xtk > OFF_ROUTE_NM,
        "next": {"ident": b["ident"], "dist_nm": round(to_next, 1), "eta": eta(to_next)},
        "dest_eta": eta(to_go),
        "tod_nm": round(tod_nm, 1) if tod_nm is not None and tod_nm > 0 else None,
    }
