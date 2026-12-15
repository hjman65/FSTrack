import os

import pytest
from fastapi.testclient import TestClient

from fstrack.airports import AirportDB
from fstrack.diagrams import DiagramError, DiagramStore, _stitch, to_geojson
from fstrack.gfs import GfsError
from fstrack.logbook import Logbook
from fstrack.server import create_app
from fstrack.service import TrackerService
from fstrack.tracker import FlightTracker
from fstrack.weather import Weather, WeatherError



class FakeRadar:
    """Stands in for NOAA's forecast."""
    def get(self):
        return {"now": 5400.0, "low": -20.0, "step": 0.4, "frames": [{"time": 3600, "run": 0, "png": "QQ=="}, {"time": 7200, "run": 0, "png": "Qg=="}]}


RADAR = {"host": "https://tilecache.rainviewer.com",
         "radar": {"past": [{"time": 1, "path": "/v2/radar/a"}, {"time": 2, "path": "/v2/radar/b"}]}}
METARS = [{"icaoId": "KSEA", "lat": 47.44, "lon": -122.31, "rawOb": "KSEA 061653Z 18008KT 10SM", "fltCat": "VFR",
           "obsTime": 2, "receiptTime": "dropped"},
          {"icaoId": "KSEA", "lat": 47.44, "lon": -122.31, "rawOb": "KSEA 061553Z older", "fltCat": "IFR", "obsTime": 1}]
SIGMET = {"type": "FeatureCollection", "features": [
    {"type": "Feature", "geometry": {"type": "Polygon", "coordinates": [[[0, 0], [1, 0], [1, 1], [0, 0]]]},
     "properties": {"airSigmetType": "SIGMET", "hazard": "TURB", "altitudeLow1": 23000, "altitudeHi2": 30000,
                    "rawAirSigmet": "SIGMET NOVEMBER 1"}},
    {"type": "Feature", "geometry": None, "properties": {}},
]}


def fake_get(calls):
    def get(url, timeout=20.0):
        calls.append(url)
        if "rainviewer" in url:
            return RADAR
        if "metar" in url:
            return METARS
        if "airsigmet" in url:
            return SIGMET
        return None  # isigmet: nothing in force

    return get


def test_weather_parsing_and_cache():
    calls = []
    wx = Weather(fake_get(calls), radar=FakeRadar())
    assert [f["png"] for f in wx.radar()["frames"]] == ["QQ==", "Qg=="]
    assert wx.radar()["radar"]["path"] == "/v2/radar/b"  # the newest
    assert ["png" in f for f in wx.radar("3600")["frames"]] == [False, True]  # not sent twice
    m = wx.metars(47.1, -122.9, 47.9, -121.9)
    assert len(m) == 1 and m[0]["fltCat"] == "VFR" and "receiptTime" not in m[0]  # newest report wins
    assert "bbox=46%2C-124%2C48%2C-120" in calls[-1] and "hours=2" in calls[-1]  # snapped to a 2-degree grid
    wx.metars(46.5, -123.5, 47.5, -121.5)  # same grid box: served from cache
    s = wx.sigmets()
    [f] = s["features"]
    assert f["properties"]["hazard"] == "TURB" and f["properties"]["base_ft"] == 23000
    wx.sigmets()
    assert len(calls) == 4  # radar, metar, airsigmet, isigmet; everything else cached
    with pytest.raises(WeatherError):
        wx.metars(0, 0, 85, 85)  # too big an area


def test_weather_serves_stale_data_when_offline():
    calls = []
    wx = Weather(fake_get(calls), radar=FakeRadar())
    wx.metars(47, -123, 48, -122)
    wx._cache = {k: (0, v[1]) for k, v in wx._cache.items()}  # expire it

    def offline(url, timeout=20.0):
        raise WeatherError("offline")

    wx._get = offline
    assert wx.metars(47, -123, 48, -122)  # stale copy
    with pytest.raises(WeatherError):
        wx.metars(1, 1, 2, 2)  # nothing cached for this area


OSM = {"elements": [
    {"type": "node", "id": 1, "lat": 47.44, "lon": -122.30, "tags": {"aeroway": "gate", "ref": "B8"}},
    {"type": "node", "id": 2, "lat": 47.44, "lon": -122.30, "tags": {"aeroway": "windsock"}},
    {"type": "way", "id": 3, "tags": {"aeroway": "taxiway", "ref": "A", "width": "23 m"},
     "geometry": [{"lat": 47.43, "lon": -122.30}, {"lat": 47.44, "lon": -122.30}]},
    {"type": "way", "id": 4, "tags": {"aeroway": "apron"},
     "geometry": [{"lat": 0, "lon": 0}, {"lat": 0, "lon": 1}, {"lat": 1, "lon": 1}, {"lat": 0, "lon": 0}]},
    {"type": "relation", "id": 5, "tags": {"aeroway": "terminal", "name": "Main"}, "members": [
        {"type": "way", "role": "outer", "geometry": [{"lat": 0, "lon": 0}, {"lat": 0, "lon": 1}]},
        {"type": "way", "role": "outer", "geometry": [{"lat": 1, "lon": 1}, {"lat": 0, "lon": 1}]},
        {"type": "way", "role": "outer", "geometry": [{"lat": 1, "lon": 1}, {"lat": 0, "lon": 0}]},
    ]},
]}


def test_osm_to_geojson():
    gj = to_geojson(OSM)
    kinds = {(f["properties"]["kind"], f["geometry"]["type"]) for f in gj["features"]}
    assert kinds == {("gate", "Point"), ("taxiway", "LineString"), ("apron", "Polygon"), ("terminal", "MultiPolygon")}
    taxi = next(f for f in gj["features"] if f["properties"]["kind"] == "taxiway")
    assert taxi["properties"]["ref"] == "A" and taxi["properties"]["width"] == 23.0
    term = next(f for f in gj["features"] if f["properties"]["kind"] == "terminal")
    ring = term["geometry"]["coordinates"][0][0]
    assert ring[0] == ring[-1] and len(ring) == 4


def test_stitch_ignores_open_rings():
    assert _stitch([[[0, 0], [1, 0]], [[5, 5], [6, 6]]]) == []


@pytest.fixture
def airports(tmp_path):
    db = AirportDB(tmp_path / "airports.csv")
    db.load_rows(
        [{"ident": "KSEA", "type": "large_airport", "name": "Seattle", "latitude_deg": "47.4502", "longitude_deg": "-122.3088"},
         {"ident": "KBFI", "type": "medium_airport", "name": "Boeing", "latitude_deg": "47.53", "longitude_deg": "-122.30"},
         {"ident": "WA99", "type": "heliport", "name": "Heli", "latitude_deg": "47.45", "longitude_deg": "-122.30"}],
        [{"airport_ident": i, "le_ident": "16", "he_ident": "34", "le_latitude_deg": "47.46", "le_longitude_deg": "-122.31",
          "he_latitude_deg": "47.43", "he_longitude_deg": "-122.31", "closed": "0"} for i in ("KSEA", "KBFI", "WA99")],
    )
    return db


class FakeTiles:
    """Stands in for OpenFreeMap: one taxiway line wherever it's asked."""

    def __init__(self, fail=False):
        self.calls, self.fail = [], fail

    def features(self, south, west, north, east):
        self.calls.append((south, west, north, east))
        if self.fail:
            raise DiagramError("map tiles unavailable: offline")
        return [{"type": "Feature", "properties": {"kind": "taxiway", "ref": "B", "name": None, "width": None},
                 "geometry": {"type": "LineString", "coordinates": [[west, south], [east, north]]}}]


def test_diagram_store_basic_at_once_then_full(tmp_path, airports):
    queries = []

    def fetch(q):
        queries.append(q)
        return OSM

    tiles = FakeTiles()
    st = DiagramStore(tmp_path / "diagrams", airports, fetch=fetch, tiles=tiles, background=False)
    first = st.get("ksea")
    assert first["airport"] == "KSEA" and first["detail"] == "basic" and len(first["features"]) == 1
    assert "OpenFreeMap" in first["attribution"]
    s, w, n, e = tiles.calls[0]
    assert s < 47.4502 < n and w < -122.3088 < e
    assert st.get("KSEA")["detail"] == "basic" and len(tiles.calls) == 1  # from the disk cache
    assert queries == []  # Overpass is only asked in the background
    st.run_upgrades()
    assert len(queries) == 1 and '"aeroway"' in queries[0]
    full = st.get("KSEA")
    assert full["detail"] == "full" and len(full["features"]) == 4
    assert not (tmp_path / "diagrams" / "KSEA.basic.geojson").exists()
    st.run_upgrades()
    assert len(queries) == 1  # nothing left to upgrade
    with pytest.raises(DiagramError, match="unknown"):
        st.get("ZZZZ")


def test_diagram_store_backs_off_and_falls_back(tmp_path, airports):
    queries = []

    def down(q):
        queries.append(q)
        raise DiagramError("OpenStreetMap data unavailable: 504")

    st = DiagramStore(tmp_path / "d", airports, fetch=down, tiles=FakeTiles(), background=False)
    assert st.get("KBFI")["detail"] == "basic"
    st.run_upgrades()
    assert st.get("KBFI")["detail"] == "basic"  # the basic diagram stays when Overpass fails
    st.run_upgrades()
    assert len(queries) == 1  # recent failure: don't retry yet

    # Tiles down too: an out-of-date copy beats nothing; with no copy at all, it's an error.
    offline = DiagramStore(tmp_path / "d", airports, fetch=down, tiles=FakeTiles(fail=True), background=False)
    basic = tmp_path / "d" / "KBFI.basic.geojson"
    os.utime(basic, (0, 0))
    assert offline.get("KBFI")["detail"] == "basic"
    with pytest.raises(DiagramError, match="tiles"):
        offline.get("KSEA")


def test_airports_in_box(airports):
    assert [a.ident for a in airports.airports_in(47.3, -122.5, 47.6, -122.1)] == ["KSEA", "KBFI"]


def test_api(tmp_path, airports):
    logbook = Logbook(":memory:")
    calls = []
    app = create_app(TrackerService([], FlightTracker(logbook)), logbook, airports=airports,
                     weather=Weather(fake_get(calls), radar=FakeRadar()),
                     diagrams=(store := DiagramStore(tmp_path / "d", airports, fetch=lambda q: OSM, tiles=FakeTiles(),
                                                     background=False)))
    c = TestClient(app)
    assert len(c.get("/api/wx/radar").json()["frames"]) == 2
    assert c.get("/api/wx/metars", params={"south": 47, "west": -123, "north": 48, "east": -122}).json()[0]["icaoId"] == "KSEA"
    assert c.get("/api/wx/metars", params={"south": 0, "west": 0, "north": 89, "east": 120}).status_code == 503
    assert len(c.get("/api/wx/sigmets").json()["features"]) == 1
    near = c.get("/api/diagrams", params={"south": 47.3, "west": -122.5, "north": 47.6, "east": -122.1}).json()
    assert [a["ident"] for a in near] == ["KSEA", "KBFI"]
    assert c.get("/api/airports/KSEA/diagram").json()["detail"] == "basic"
    store.run_upgrades()
    assert len(c.get("/api/airports/KSEA/diagram").json()["features"]) == 4
    assert c.get("/api/airports/ZZZZ/diagram").status_code == 404


def test_overpass_rejects_error_pages(monkeypatch):
    import io
    import json as _json

    from fstrack import diagrams

    replies = iter([
        io.BytesIO(b"<html>runtime error</html>"),  # mirror answering 200 with an HTML error
        io.BytesIO(_json.dumps({"elements": [], "remark": "runtime error: timed out"}).encode()),
        io.BytesIO(_json.dumps({"elements": [{"type": "node"}]}).encode()),
    ])
    monkeypatch.setattr(diagrams.urllib.request, "urlopen", lambda req, timeout: next(replies))
    assert diagrams._overpass("q") == {"elements": [{"type": "node"}]}

    replies = iter([io.BytesIO(b"<html/>")] * 3)
    with pytest.raises(DiagramError):
        diagrams._overpass("q")


def test_radar_or_forecast_alone_when_the_other_is_down():
    class Down:
        def get(self):
            raise GfsError("offline")

    def offline(url, timeout=20.0):
        raise WeatherError("offline")
    only_radar = Weather(fake_get([]), radar=Down()).radar()
    assert only_radar["frames"] == [] and only_radar["radar"]["time"] == 2
    only_forecast = Weather(offline, radar=FakeRadar()).radar()
    assert len(only_forecast["frames"]) == 2 and only_forecast["radar"] is None
    with pytest.raises(WeatherError):
        Weather(offline, radar=Down()).radar()
