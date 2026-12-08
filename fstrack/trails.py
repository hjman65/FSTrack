"""Where other aircraft have been, so the map can draw the line behind one you click.

Neither the sims nor VATSIM give an aircraft's past positions, only where it is now, so each
source's positions are recorded here as they come in. A trail therefore starts when FSTrack
first saw the aircraft: for sim traffic, when it came into range; for VATSIM, when FSTrack
started (it records in the background, see Vatsim.record_in_background) or, with that turned
off, when the VATSIM layer was switched on.

Each point carries the time the aircraft was there, so a map drawing an aircraft a little in the
past (VATSIM pilots, moved along their path between feeds) can leave out the points it hasn't
reached yet. Points are kept compactly (VATSIM has ~1500 pilots online) and at most max_points per aircraft:
when a trail fills up, every other point is dropped, so a long flight keeps its whole shape at
a coarser spacing.
"""

from __future__ import annotations

import threading
import time
from array import array
from collections.abc import Iterable

from .models import haversine_nm

TELEPORT_NM = 50.0  # a bigger jump between two updates is a new flight or a slew: start over


class Trails:
    def __init__(self, min_nm: float, max_points: int = 400, forget_s: float = 600.0, clock=time.monotonic):
        self.min_nm = min_nm  # spacing between recorded points
        self.max_points = max_points
        self.forget_s = forget_s  # drop an aircraft not seen for this long
        self._clock = clock
        self._lock = threading.Lock()
        self._trails: dict[str, array] = {}  # id -> lat, lon, time, lat, lon, time, ...
        self._seen: dict[str, float] = {}
        self._last_update = float("-inf")

    def update(self, positions: Iterable[tuple[str, float, float, float]]) -> None:
        """Record (id, lat, lon, Unix time) for every aircraft in one update from the source."""
        now = self._clock()
        with self._lock:
            if now - self._last_update > self.forget_s:  # updates stopped for a while (VATSIM layer off)
                self._trails.clear()
                self._seen.clear()
            self._last_update = now
            for key, lat, lon, t in positions:
                self._seen[key] = now
                pts = self._trails.get(key)
                if pts is None or not pts:
                    self._trails[key] = array("d", (lat, lon, t))
                    continue
                d = haversine_nm(pts[-3], pts[-2], lat, lon)
                if d > TELEPORT_NM:
                    self._trails[key] = array("d", (lat, lon, t))
                elif d >= self.min_nm:
                    pts.extend((lat, lon, t))
                    if len(pts) // 3 > self.max_points:
                        self._trails[key] = _thin(pts)
            for key in [k for k, t in self._seen.items() if now - t > self.forget_s]:
                del self._seen[key], self._trails[key]

    def get(self, key: str) -> list[list[float]]:
        """The recorded points, oldest first, as [lat, lon, Unix time]."""
        with self._lock:
            pts = self._trails.get(key)
            if not pts:
                return []
            return [[round(pts[i], 5), round(pts[i + 1], 5), round(pts[i + 2], 1)] for i in range(0, len(pts), 3)]


def _thin(pts: array) -> array:
    """Every other point, always keeping the newest."""
    n = len(pts) // 3
    keep = list(range(0, n - 1, 2)) + [n - 1]
    out = array("d")
    for i in keep:
        out.extend(pts[3 * i:3 * i + 3])
    return out
