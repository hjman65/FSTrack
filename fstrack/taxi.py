"""Ground paths that follow the taxiways.

A recorded trail on the ground can have points far apart: FSTrack's VATSIM recorder keeps a
point a minute, and in a minute an aircraft can roll out, turn off the runway and taxi along a
parallel taxiway. Joining two such points with a curve cuts across the grass. Instead, the way
between them is found on the airport's taxi network (taxiway, taxilane and gate lead-in lines
from the airport diagram, plus runway centrelines) and the trail gets points along it.

Only gaps that are worth it are routed, and only when the route is believable: both ends close
to the network, the route leaving and arriving the way the aircraft was pointing, and short
enough for the aircraft to have covered it in the time. Otherwise the gap is left as it was.
"""

from __future__ import annotations

import heapq
import logging
import math
import threading
from collections import OrderedDict

from .models import haversine_nm

log = logging.getLogger(__name__)

M_PER_DEG = 111_320.0
NM = 1852.0
LINE_KINDS = {"taxiway", "taxilane", "parking_position"}
MERGE_M = 4.0          # line ends this close are one junction (tiles round positions to ~2.5 m)
JOIN_M = 12.0          # a line ending this close to another line joins it there
RUNWAY_JOIN_M = 60.0   # ... or this close to a runway centreline (OSM taxiways stop at its edge)
SNAP_M = 40.0          # an aircraft this far from the network is somewhere else (gate, grass)
CELL_M = 100.0
MIN_GAP_NM = 0.12      # closer points are drawn well enough by the map's curves
MAX_GAP_S = 600.0
DIRECTION_KT = 6.0     # slower than this (or pushing back), the heading doesn't say which way it moves
CORNER_M = 30.0        # corners are rounded with up to this radius


class TaxiNetwork:
    """The taxi lines of one airport as a graph, on a flat local map in metres."""

    def __init__(self, lat0: float, lon0: float, lines: list[list[tuple[float, float]]],
                 runways: list[tuple[float, float, float, float]]):
        self.lat0, self.lon0 = lat0, lon0
        self.k = max(math.cos(math.radians(lat0)), 0.01)
        polylines = [[self.xy(la, lo) for la, lo in ln] for ln in lines if len(ln) >= 2]
        polylines = [(p, False) for p in polylines]
        polylines += [([self.xy(a, b), self.xy(c, d)], True) for a, b, c, d in runways]

        # Every straight piece, with where along it (0-1) other lines cross or join it.
        segs: list[list] = []  # [ax, ay, bx, by, is_runway, cuts, line number]
        for n, (pts, rwy) in enumerate(polylines):
            for (ax, ay), (bx, by) in zip(pts, pts[1:]):
                if math.hypot(bx - ax, by - ay) > 0.01:
                    segs.append([ax, ay, bx, by, rwy, {0.0, 1.0}, n])
        grid = self._grid(segs, pad=RUNWAY_JOIN_M)
        joins: list[tuple[tuple[float, float], tuple[float, float]]] = []
        for i, s in enumerate(segs):
            for j in self._near(grid, s):
                if j <= i:
                    continue
                hit = _cross(s, segs[j])
                if hit:
                    s[5].add(hit[0])
                    segs[j][5].add(hit[1])
        # Line ends that stop short of (or a little past) another line join it.
        for n, (pts, rwy) in enumerate(polylines):
            if rwy:
                continue
            for end in (pts[0], pts[-1]):
                best = None
                for j in self._near(grid, (end[0], end[1], end[0], end[1])):
                    s = segs[j]
                    if s[6] == n:
                        continue
                    t, d = _project(end, s)
                    limit = RUNWAY_JOIN_M if s[4] else JOIN_M
                    if d <= limit and (best is None or d < best[0]):
                        best = (d, j, t)
                if best:
                    _, j, t = best
                    segs[j][5].add(t)
                    s = segs[j]
                    joins.append((end, (s[0] + (s[2] - s[0]) * t, s[1] + (s[3] - s[1]) * t)))

        self.nodes: list[tuple[float, float]] = []
        self._node_grid: dict[tuple[int, int], list[int]] = {}
        self.adj: list[dict[int, float]] = []
        for ax, ay, bx, by, _, cuts, _ in segs:
            ids = [self._node(ax + (bx - ax) * t, ay + (by - ay) * t) for t in sorted(cuts)]
            for u, v in zip(ids, ids[1:]):
                self._edge(u, v)
        for a, b in joins:
            self._edge(self._node(*a), self._node(*b))
        self.edges = [(u, v) for u in range(len(self.nodes)) for v in self.adj[u] if u < v]
        self._edge_grid = self._grid([(*self.nodes[u], *self.nodes[v]) for u, v in self.edges], pad=SNAP_M)

    # ---- building
    def xy(self, lat: float, lon: float) -> tuple[float, float]:
        return ((((lon - self.lon0 + 540) % 360) - 180) * M_PER_DEG * self.k, (lat - self.lat0) * M_PER_DEG)

    def latlon(self, x: float, y: float) -> tuple[float, float]:
        return self.lat0 + y / M_PER_DEG, ((self.lon0 + x / M_PER_DEG / self.k + 540) % 360) - 180

    @staticmethod
    def _grid(segs, pad: float) -> dict[tuple[int, int], list[int]]:
        grid: dict[tuple[int, int], list[int]] = {}
        for i, s in enumerate(segs):
            for c in _cells(s, pad):
                grid.setdefault(c, []).append(i)
        return grid

    @staticmethod
    def _near(grid, s) -> set[int]:
        out: set[int] = set()
        for c in _cells(s, 0.0):
            out.update(grid.get(c, ()))
        return out

    def _node(self, x: float, y: float) -> int:
        cx, cy = int(x // MERGE_M), int(y // MERGE_M)
        for dx in (-1, 0, 1):
            for dy in (-1, 0, 1):
                for n in self._node_grid.get((cx + dx, cy + dy), ()):
                    nx, ny = self.nodes[n]
                    if math.hypot(nx - x, ny - y) <= MERGE_M:
                        return n
        self.nodes.append((x, y))
        self.adj.append({})
        self._node_grid.setdefault((cx, cy), []).append(len(self.nodes) - 1)
        return len(self.nodes) - 1

    def _edge(self, u: int, v: int) -> None:
        if u != v:
            d = math.dist(self.nodes[u], self.nodes[v])
            self.adj[u][v] = self.adj[v][u] = d

    # ---- using
    def snap(self, p: tuple[float, float], heading: float | None):
        """The nearest place on the network: (distance, edge u, edge v, fraction along u->v),
        among the nearby ones preferring a line running the way the aircraft points."""
        best = None
        for i in self._near(self._edge_grid, (p[0], p[1], p[0], p[1])):
            u, v = self.edges[i]
            s = (*self.nodes[u], *self.nodes[v])
            t, d = _project(p, s)
            if d > SNAP_M:
                continue
            score = d
            if heading is not None:
                along = math.degrees(math.atan2(s[2] - s[0], s[3] - s[1]))
                off = abs(((heading - along + 90) % 180) - 90)  # 0 = lined up either way, 90 = across
                score += off * 0.4
            if best is None or score < best[0]:
                best = (score, d, u, v, t)
        return best[1:] if best else None

    def route(self, a: tuple[float, float], ha: float | None, b: tuple[float, float], hb: float | None,
              max_m: float) -> list[tuple[float, float]] | None:
        """The shortest way from a to b along the network, leaving a along heading ha and
        arriving at b along hb (None: either way), no longer than max_m. Points in metres."""
        sa, sb = self.snap(a, ha), self.snap(b, hb)
        if not sa or not sb:
            return None
        _, ua, va, ta = sa
        _, ub, vb, tb = sb
        pa = _lerp(self.nodes[ua], self.nodes[va], ta)
        pb = _lerp(self.nodes[ub], self.nodes[vb], tb)

        def ok(frm, to, heading):
            if heading is None or math.dist(frm, to) < 1:
                return True
            d = math.degrees(math.atan2(to[0] - frm[0], to[1] - frm[1]))
            return abs(((heading - d + 180) % 360) - 180) < 90

        best: tuple[float, list] | None = None
        if {ua, va} == {ub, vb}:  # both on one edge: straight along it, if that's the way it went
            if ok(pa, pb, ha) and ok(pa, pb, hb) or math.dist(pa, pb) < 1:
                best = (math.dist(pa, pb), [pa, pb])
        starts = {n: math.dist(pa, self.nodes[n]) for n in (ua, va) if ok(pa, self.nodes[n], ha)}
        ends = {n: math.dist(pb, self.nodes[n]) for n in (ub, vb) if ok(self.nodes[n], pb, hb)}
        if starts and ends:
            dist = dict(starts)
            prev: dict[int, int | None] = {n: None for n in starts}
            heap = [(d, n) for n, d in starts.items()]
            heapq.heapify(heap)
            done: set[int] = set()
            while heap:
                d, n = heapq.heappop(heap)
                if n in done:
                    continue
                done.add(n)
                if d > max_m or (best and d >= best[0]):
                    break
                if n in ends:
                    total = d + ends[n]
                    if best is None or total < best[0]:
                        path, m = [], n
                        while m is not None:
                            path.append(self.nodes[m])
                            m = prev[m]
                        best = (total, [pa, *reversed(path), pb])
                for m, w in self.adj[n].items():
                    nd = d + w
                    if nd < dist.get(m, math.inf):
                        dist[m] = nd
                        prev[m] = n
                        heapq.heappush(heap, (nd, m))
        if not best or best[0] > max_m:
            return None
        return best[1]


def _cells(s, pad: float):
    x0, x1 = sorted((s[0], s[2]))
    y0, y1 = sorted((s[1], s[3]))
    for cx in range(int((x0 - pad) // CELL_M), int((x1 + pad) // CELL_M) + 1):
        for cy in range(int((y0 - pad) // CELL_M), int((y1 + pad) // CELL_M) + 1):
            yield cx, cy


def _project(p, s) -> tuple[float, float]:
    """(fraction along segment s, distance from it) of point p's nearest point on s."""
    ax, ay, bx, by = s[0], s[1], s[2], s[3]
    dx, dy = bx - ax, by - ay
    l2 = dx * dx + dy * dy
    t = 0.0 if l2 == 0 else max(0.0, min(1.0, ((p[0] - ax) * dx + (p[1] - ay) * dy) / l2))
    return t, math.hypot(ax + dx * t - p[0], ay + dy * t - p[1])


def _cross(s, r) -> tuple[float, float] | None:
    """Where segments s and r cross: (fraction along s, fraction along r)."""
    d1x, d1y, d2x, d2y = s[2] - s[0], s[3] - s[1], r[2] - r[0], r[3] - r[1]
    den = d1x * d2y - d1y * d2x
    if abs(den) < 1e-9:
        return None
    ex, ey = r[0] - s[0], r[1] - s[1]
    t = (ex * d2y - ey * d2x) / den
    u = (ex * d1y - ey * d1x) / den
    if -1e-9 <= t <= 1 + 1e-9 and -1e-9 <= u <= 1 + 1e-9:
        return min(max(t, 0.0), 1.0), min(max(u, 0.0), 1.0)
    return None


def _lerp(a, b, t):
    return a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t


def round_corners(pts: list[tuple[float, float]], radius: float = CORNER_M) -> list[tuple[float, float]]:
    """The path with its corners replaced by curves, so a turn at a junction is a turn."""
    clean = [pts[0]]
    for p in pts[1:]:
        if math.dist(p, clean[-1]) > 0.5:
            clean.append(p)
    if len(clean) < 3:
        return clean
    out = [clean[0]]
    for i in range(1, len(clean) - 1):
        a, c, b = clean[i - 1], clean[i], clean[i + 1]
        la, lb = math.dist(a, c), math.dist(c, b)
        v1 = ((c[0] - a[0]) / la, (c[1] - a[1]) / la)
        v2 = ((b[0] - c[0]) / lb, (b[1] - c[1]) / lb)
        turn = math.degrees(math.acos(max(-1.0, min(1.0, v1[0] * v2[0] + v1[1] * v2[1]))))
        r = min(radius, la * 0.45, lb * 0.45)
        if turn < 8 or r < 1:
            out.append(c)
            continue
        p0 = (c[0] - v1[0] * r, c[1] - v1[1] * r)
        p2 = (c[0] + v2[0] * r, c[1] + v2[1] * r)
        n = max(2, int(turn / 15))
        for j in range(n + 1):  # a quadratic Bezier from p0 to p2 with the corner as its control point
            f = j / n
            out.append(((1 - f) ** 2 * p0[0] + 2 * (1 - f) * f * c[0] + f * f * p2[0],
                        (1 - f) ** 2 * p0[1] + 2 * (1 - f) * f * c[1] + f * f * p2[1]))
    out.append(clean[-1])
    return out


def network_from_diagram(lat0: float, lon0: float, diagram: dict, runways) -> TaxiNetwork:
    lines = []
    for f in diagram.get("features", []):
        if f.get("properties", {}).get("kind") in LINE_KINDS and f["geometry"]["type"] == "LineString":
            lines.append([(c[1], c[0]) for c in f["geometry"]["coordinates"]])
    rwys = [(r.le_lat, r.le_lon, r.he_lat, r.he_lon) for r in runways if r.has_coords and not r.closed]
    return TaxiNetwork(lat0, lon0, lines, rwys)


class TaxiRoutes:
    """Makes trails follow the taxiways, using airport diagrams. A diagram not loaded yet is
    loaded in the background, and the trail is left as it is until then."""

    def __init__(self, airports, diagrams, background: bool = True, max_networks: int = 12):
        self.airports = airports
        self.diagrams = diagrams
        self._background = background
        self._max = max_networks
        self._networks: OrderedDict[str, TaxiNetwork | None] = OrderedDict()
        self._loading: set[str] = set()
        self._routes: OrderedDict[tuple, list] = OrderedDict()
        self._lock = threading.Lock()

    def _network(self, ident: str) -> TaxiNetwork | None:
        with self._lock:
            if ident in self._networks:
                self._networks.move_to_end(ident)
                return self._networks[ident]
            if ident in self._loading:
                return None
            self._loading.add(ident)
        if self._background:
            threading.Thread(target=self._load, args=(ident,), name=f"taxi-{ident}", daemon=True).start()
            return None
        self._load(ident)
        return self._networks.get(ident)

    def _load(self, ident: str) -> None:
        net = None
        try:
            a = self.airports.get(ident)
            net = network_from_diagram(a.lat, a.lon, self.diagrams.get(ident), a.runways)
        except Exception as exc:  # noqa: BLE001 - no diagram (or a bad one): trails stay as they are
            log.info("No taxi network for %s: %s", ident, exc)
        with self._lock:
            self._loading.discard(ident)
            self._networks[ident] = net
            while len(self._networks) > self._max:
                self._networks.popitem(last=False)

    def apply(self, points: list[list]) -> list[list]:
        """Trail points [lat, lon, t, ground, heading, kt, ft] with the long gaps on the ground
        filled in along the taxiways."""
        if len(points) < 2:
            return points
        out = [points[0]]
        for a, b in zip(points, points[1:]):
            out.extend(self._between(a, b))
            out.append(b)
        return out

    def _between(self, a: list, b: list) -> list[list]:
        if not (a[3] or b[3]) or len(a) < 6 or len(b) < 6:
            return []
        dt = b[2] - a[2]
        gap = haversine_nm(a[0], a[1], b[0], b[1])
        if gap < MIN_GAP_NM or not 0 < dt <= MAX_GAP_S:
            return []
        if not (a[3] and b[3]) and len(a) > 6 and len(b) > 6 and a[6] is not None and b[6] is not None \
                and abs(a[6] - b[6]) > 150:
            return []  # one end in the air, not just rolling out or taking off
        key = (tuple(a[:6]), tuple(b[:6]))
        with self._lock:
            if key in self._routes:
                self._routes.move_to_end(key)
                return self._routes[key]
        ap = self.airports.nearest(a[0], a[1], max_nm=5.0) or self.airports.nearest(b[0], b[1], max_nm=5.0)
        net = self._network(ap.ident) if ap else None
        if net is None:
            return []  # not cached: the diagram may arrive later
        fill = self._fill(net, a, b, dt)
        with self._lock:
            self._routes[key] = fill
            while len(self._routes) > 4000:
                self._routes.popitem(last=False)
        return fill

    @staticmethod
    def _fill(net: TaxiNetwork, a: list, b: list, dt: float) -> list[list]:
        ka, kb = a[5] or 0, b[5] or 0
        # As far as it could have gone, at a little over the faster end's speed. (Not a multiple of
        # the straight distance: rolling out and taxiing back along a parallel taxiway is a long
        # way round between two close points.)
        reach = max(ka, kb, 25) * 1.5 * dt / 3600 * NM + 150
        pa, pb = net.xy(a[0], a[1]), net.xy(b[0], b[1])
        path = net.route(pa, a[4] if ka >= DIRECTION_KT else None, pb, b[4] if kb >= DIRECTION_KT else None, reach)
        if not path:
            return []
        path = round_corners([pa, *path, pb])
        # Time along it: speed changing evenly from one end's to the other's, fitted to the time taken.
        cum = [0.0]
        for p, q in zip(path, path[1:]):
            cum.append(cum[-1] + math.dist(p, q))
        total = cum[-1]
        if total < 1:
            return []
        va, vb = max(ka, 3.0), max(kb, 3.0)
        speed = [va + (vb - va) * s / total for s in cum]
        tau = [0.0]
        for i in range(1, len(path)):
            tau.append(tau[-1] + (cum[i] - cum[i - 1]) / ((speed[i] + speed[i - 1]) / 2))
        scale = tau[-1] / dt  # times the nominal speed: metres a second
        ground = 1 if (a[3] or b[3]) else 0
        fa, fb = (a[6] if len(a) > 6 else None), (b[6] if len(b) > 6 else None)
        out = []
        for i in range(1, len(path) - 1):
            x, y = path[i]
            lat, lon = net.latlon(x, y)
            px, py = path[i - 1]
            nx, ny = path[i + 1]
            hdg = math.degrees(math.atan2(nx - px, ny - py)) % 360
            f = tau[i] / tau[-1]
            ft = None if fa is None or fb is None else round(fa + (fb - fa) * f)
            out.append([round(lat, 6), round(lon, 6), round(a[2] + dt * f, 1), ground, round(hdg),
                        round(speed[i] * scale * 3600 / NM), ft])
        return out

