import math

from fstrack.airports import Airport, Runway
from fstrack.taxi import TaxiNetwork, TaxiRoutes, round_corners

LAT0, LON0 = 40.0, -112.0
K = math.cos(math.radians(LAT0))


def ll(x, y):
    """Metres east/north of the airport -> (lat, lon)."""
    return LAT0 + y / 111_320, LON0 + x / 111_320 / K


def line(*xy):
    return {"type": "Feature", "properties": {"kind": "taxiway"},
            "geometry": {"type": "LineString", "coordinates": [[ll(x, y)[1], ll(x, y)[0]] for x, y in xy]}}


# A runway running north-south at x=0, from y=-1500 to y=1500; a parallel taxiway 200 m east,
# joined to it by a link at its south end and one in the middle. The taxiway lines stop at the
# runway centreline, as OSM's do.
RUNWAY = Runway("TEST", "18", "36", 10000, 150, "ASP", True, False, *ll(0, 1500), *ll(0, -1500))
DIAGRAM = {"features": [
    line((200, 1400), (200, -1400)),
    line((0, -1400), (200, -1400)),
    line((0, 0), (200, 0)),
]}


class Airports:
    a = Airport("TEST", "Test", "large_airport", LAT0, LON0, runways=[RUNWAY])

    def nearest(self, lat, lon, max_nm=4.0):
        return self.a

    def get(self, code):
        return self.a


class Diagrams:
    def __init__(self):
        self.calls = 0

    def get(self, code):
        self.calls += 1
        return DIAGRAM


def off_network_m(pt):
    """How far a trail point is from the nearest line."""
    lat, lon = pt[0], pt[1]
    x, y = (lon - LON0) * 111_320 * K, (lat - LAT0) * 111_320
    d_rwy = abs(x) if -1500 <= y <= 1500 else math.inf
    d_twy = abs(x - 200) if -1400 <= y <= 1400 else math.inf
    d_link = min(abs(y + 1400), abs(y)) if 0 <= x <= 200 else math.inf
    return min(d_rwy, d_twy, d_link)


def point(x, y, t, ground, hdg, kt, ft=4000):
    lat, lon = ll(x, y)
    return [lat, lon, t, ground, hdg, kt, ft]


def test_a_landing_rollout_follows_the_runway_and_taxiway_not_the_grass():
    routes = TaxiRoutes(Airports(), Diagrams(), background=False)
    # Slowing on the runway heading south below the middle link, a minute later heading north on
    # the parallel taxiway: it must have gone down to the end and come back up.
    a = point(0, -600, 1000, 1, 180, 40)
    b = point(200, -900, 1090, 1, 0, 20)
    out = routes.apply([a, b])
    assert out[0] == a and out[-1] == b
    filled = out[1:-1]
    assert len(filled) > 5
    # Corners are rounded, so the path cuts inside them by a few metres at most.
    assert max(off_network_m(p) for p in filled) < 12
    assert min(ll_y(p) for p in filled) < -1350  # went down to the end link
    ts = [p[2] for p in out]
    assert ts == sorted(ts) and all(p[3] == 1 for p in filled)


def ll_y(p):
    return (p[0] - LAT0) * 111_320


def test_heading_decides_the_way_round():
    routes = TaxiRoutes(Airports(), Diagrams(), background=False)
    # Heading north on the runway, then north on the taxiway: the middle link, not the end one.
    out = routes.apply([point(0, -600, 1000, 1, 0, 20), point(200, 300, 1060, 1, 0, 20)])
    assert len(out) > 2
    assert min(ll_y(p) for p in out) > -620


def test_gaps_left_alone():
    routes = TaxiRoutes(Airports(), Diagrams(), background=False)
    near = [point(0, -600, 1000, 1, 180, 20), point(0, -700, 1010, 1, 180, 20)]  # close: curves do it
    assert routes.apply(near) == near
    flying = [point(0, -600, 1000, 0, 180, 140, 6000), point(200, -900, 1060, 0, 0, 140, 6000)]
    assert routes.apply(flying) == flying
    off = [point(0, -600, 1000, 1, 180, 40), point(600, -900, 1090, 1, 0, 20)]  # B 400 m from any line
    assert routes.apply(off) == off
    too_far = [point(0, -600, 1000, 1, 180, 5), point(200, -900, 1010, 1, 0, 5)]  # 1.8 km in 10 s at 5 kt
    assert routes.apply(too_far) == too_far


def test_diagram_loaded_once_and_in_the_background():
    diagrams = Diagrams()
    routes = TaxiRoutes(Airports(), diagrams, background=True)
    pts = [point(0, -600, 1000, 1, 180, 40), point(200, -900, 1090, 1, 0, 20)]
    assert routes.apply(pts) == pts  # not loaded yet: as it was
    for th in __import__("threading").enumerate():
        if th.name.startswith("taxi-"):
            th.join(5)
    assert len(routes.apply(pts)) > 2
    routes.apply(pts)
    assert diagrams.calls == 1


def test_network_joins_lines_that_end_on_the_runway():
    net = TaxiNetwork(LAT0, LON0, [[ll(0, 0), ll(200, 0)]], [(*ll(0, 1500), *ll(0, -1500))])
    seen, todo = {0}, [0]
    while todo:
        for v in net.adj[todo.pop()]:
            if v not in seen:
                seen.add(v)
                todo.append(v)
    assert len(seen) == len(net.nodes)


def test_round_corners_keeps_the_ends_and_smooths_the_turn():
    out = round_corners([(0, 0), (0, 100), (100, 100)])
    assert out[0] == (0, 0) and out[-1] == (100, 100)
    assert len(out) > 4
    assert all(math.dist(p, (0, 100)) > 5 for p in out)
