"""Where is the aircraft along its planned route?"""

from __future__ import annotations

import math

from .models import haversine_nm

OFF_ROUTE_NM = 5.0  # cross-track distance that counts as off route
TERMINAL_NM = 15.0  # near the airports radar vectors are normal, so don't flag them there
MIN_GS_FOR_ETA = 50.0


def _project(lat: float, lon: float, a: dict, b: dict) -> tuple[float, float]:
    """Project the aircraft onto leg a->b on a local flat map (NM).

    Returns (fraction along the leg clamped to 0..1, cross-track distance NM).
    """
    k = math.cos(math.radians(lat))
    ax, ay = (a["lon"] - lon) * 60 * k, (a["lat"] - lat) * 60
    bx, by = (b["lon"] - lon) * 60 * k, (b["lat"] - lat) * 60
    # Handle legs that cross the antimeridian.
    if abs(bx - ax) > 180 * 60 * k:
        bx += math.copysign(360 * 60 * k, ax - bx)
    dx, dy = bx - ax, by - ay
    seg2 = dx * dx + dy * dy
    t = 0.0 if seg2 == 0 else max(0.0, min(1.0, -(ax * dx + ay * dy) / seg2))
    px, py = ax + t * dx, ay + t * dy
    return t, math.hypot(px, py)


def progress(fixes: list[dict], lat: float, lon: float, gs_kt: float, now: float,
             start_leg: int = 0, airborne: bool = True) -> dict | None:
    """Progress along `fixes` (each with lat, lon, cum_nm).

    start_leg lets callers keep moving forward along the route, so a route that
    doubles back on itself doesn't make the aircraft jump backwards.
    """
    if len(fixes) < 2:
        return None
    best = None
    for i in range(max(0, start_leg - 1), len(fixes) - 1):
        t, xtk = _project(lat, lon, fixes[i], fixes[i + 1])
        if best is None or xtk < best[2] - 0.01:
            best = (i, t, xtk)
    # Well away from the route (vectors, a shortcut, a hold, flying your own way) the nearest leg
    # can be anywhere: stay on the current one rather than jumping ahead to it, so progress
    # carries on from where you left the route once you're back on it.
    if best[0] > start_leg + 1 and best[2] > OFF_ROUTE_NM and start_leg < len(fixes) - 1:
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
