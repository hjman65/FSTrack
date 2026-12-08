"""Where other aircraft have been, so the map can draw the line behind one you click.

Neither the sims nor VATSIM give an aircraft's past positions, only where it is now, so each
source's positions are recorded here as they come in. A trail therefore starts when FSTrack
first saw the aircraft: for sim traffic, when it came into range; for VATSIM, when FSTrack
started (it records in the background, see Vatsim.record_in_background) or, with that turned
off, when the VATSIM layer was switched on.

Each point carries the time the aircraft was there, so a map drawing an aircraft a little in the
past (VATSIM pilots, moved along their path between feeds) can leave out the points it hasn't
reached yet; whether it was on the ground, so the map knows if the trail started in the air; its
altitude, which the map colours the line by; and its heading and ground speed, so the map can draw the curve it flew or taxied between two points
(the same curve it moves the aircraft along) rather than straight lines with corners. Points are kept compactly (VATSIM has ~1500 pilots online) and at most max_points
per aircraft. Every position that moved is kept, so taxiing, with its tight turns, keeps its
shape. When a trail fills up, about half its points are dropped: those on the straightest
stretches first, so turns and taxi corners keep their shape while a long flight's straight legs
lose points they don't need.
"""

from __future__ import annotations

import math
import threading
import time
from array import array
from collections.abc import Iterable

from .models import haversine_nm

STRIDE = 7  # lat, lon, time, on ground (0/1), heading, ground speed, altitude
TELEPORT_NM = 50.0  # a bigger jump between two updates is a new flight or a slew: start over


class Trails:
    def __init__(self, min_nm: float, max_points: int = 400, forget_s: float = 600.0, clock=time.monotonic):
        self.min_nm = min_nm  # spacing between recorded points
        self.max_points = max_points
        self.forget_s = forget_s  # drop an aircraft not seen for this long
        self._clock = clock
        self._lock = threading.Lock()
        self._trails: dict[str, array] = {}  # id -> STRIDE numbers per point: see update()
        self._seen: dict[str, float] = {}
        self._last_update = float("-inf")

    def update(self, positions: Iterable[tuple[str, float, float, float, bool, float, float, float]]) -> None:
        """Record (id, lat, lon, Unix time, on ground, heading, ground speed kt, altitude ft) for every
        aircraft in one update from the source."""
        now = self._clock()
        with self._lock:
            if now - self._last_update > self.forget_s:  # updates stopped for a while (VATSIM layer off)
                self._trails.clear()
                self._seen.clear()
            self._last_update = now
            for key, lat, lon, t, ground, heading, gs, alt in positions:
                self._seen[key] = now
                point = (lat, lon, t, 1.0 if ground else 0.0, heading or 0.0, gs or 0.0, alt or 0.0)
                pts = self._trails.get(key)
                if pts is None or not pts:
                    self._trails[key] = array("d", point)
                    continue
                d = haversine_nm(pts[-STRIDE], pts[-STRIDE + 1], lat, lon)
                if d > TELEPORT_NM:
                    self._trails[key] = array("d", point)
                elif d >= self.min_nm:
                    pts.extend(point)
                    if len(pts) // STRIDE > self.max_points:
                        self._trails[key] = _simplify(pts)
            for key in [k for k, t in self._seen.items() if now - t > self.forget_s]:
                del self._seen[key], self._trails[key]

    def get(self, key: str) -> list[list[float]]:
        """The recorded points, oldest first, as [lat, lon, Unix time, on ground (0/1), heading, kt, ft]."""
        with self._lock:
            pts = self._trails.get(key)
            if not pts:
                return []
            return [[round(pts[i], 5), round(pts[i + 1], 5), round(pts[i + 2], 1), int(pts[i + 3]),
                     round(pts[i + 4]), round(pts[i + 5]), round(pts[i + 6])] for i in range(0, len(pts), STRIDE)]


def _simplify(pts: array) -> array:
    """About half the points, dropping first those that matter least to the line's shape.

    A point's importance is how far it sits from the straight line between its neighbours (a
    point on a straight stretch: nothing; a corner: a lot). Neighbours of a dropped point are
    kept in the same pass, so no stretch loses two points in a row. The first and newest points
    are always kept.
    """
    n = len(pts) // STRIDE
    lat = [pts[STRIDE * i] for i in range(n)]
    lon = [pts[STRIDE * i + 1] for i in range(n)]
    k = math.cos(math.radians(lat[n // 2]))

    def off_line(i: int) -> float:  # nm from the line between points i-1 and i+1, on a local flat map
        ax, ay = (lon[i - 1] - lon[i]) * 60 * k, (lat[i - 1] - lat[i]) * 60
        bx, by = (lon[i + 1] - lon[i]) * 60 * k, (lat[i + 1] - lat[i]) * 60
        dx, dy = bx - ax, by - ay
        seg = math.hypot(dx, dy)
        return math.hypot(ax, ay) if seg == 0 else abs(ax * dy - ay * dx) / seg

    drop = [False] * n
    target, dropped = n // 2, 0
    for i in sorted(range(1, n - 1), key=off_line):
        if dropped >= target:
            break
        if not drop[i - 1] and not drop[i + 1]:
            drop[i] = True
            dropped += 1
    out = array("d")
    for i in range(n):
        if not drop[i]:
            out.extend(pts[STRIDE * i:STRIDE * (i + 1)])
    return out
