import gzip
import io
import json

import pytest
from fastapi.testclient import TestClient

from fstrack import vatsim as vatsim_mod
from fstrack.logbook import Logbook
from fstrack.server import create_app
from fstrack.service import TrackerService
from fstrack.tracker import FlightTracker
from fstrack.vatsim import CHECK_S, Vatsim, VatsimError


def pilot(callsign, lat, lon, gs=250, **fp):
    return {"cid": 1234567, "name": "Real Name KSEA", "callsign": callsign, "latitude": lat, "longitude": lon,
            "altitude": 35000, "groundspeed": gs, "heading": 370, "transponder": "4521",
            "last_updated": "2026-12-07T21:59:10.1234567Z",
            "flight_plan": {"aircraft_short": "B738", "departure": "KSEA", "arrival": "KPDX", "flight_rules": "I", **fp}}


FEED = {
    "general": {"update_timestamp": "2026-12-07T21:59:18Z"},
    "pilots": [
        pilot("ASA1", 47.4, -122.3),
        pilot("N172SP", 47.5, -122.2, gs=0, flight_rules="V"),
        pilot("QFA8", -33.9, 151.2),
        pilot("ANZ2", -37.0, 179.5),  # east of the date line...
        pilot("FJI9", -17.0, -179.5),  # ...and west of it
        {"callsign": "BROKEN", "latitude": None, "longitude": None},
    ],
}


class Feed:
    def __init__(self):
        self.calls, self.down = [], False

    def __call__(self, url):
        self.calls.append(url)
        if self.down:
            raise VatsimError("offline")
        if "status" in url:
            return {"data": {"v3": ["https://data.vatsim.net/v3/vatsim-data.json"]}}
        return FEED


@pytest.fixture
def clock():
    return [1000.0]


def test_pilots_in_view_without_vatsim_ids(clock):
    v = Vatsim(Feed(), clock=lambda: clock[0])
    res = v.pilots_in(47, -123, 48, -122)
    assert res["updated"] == "2026-12-07T21:59:18Z" and res["total"] == 2
    asa, cessna = res["pilots"]
    assert asa == {"id": "vatsim-ASA1", "callsign": "ASA1", "name": "Real Name KSEA", "lat": 47.4, "lon": -122.3, "alt_ft": 35000,
                   "heading": 10, "ground_speed_kt": 250, "on_ground": False, "squawk": "4521", "type": "B738",
                   "departure": "KSEA", "arrival": "KPDX", "rules": "IFR", "planned_alt_ft": None, "reported": 1796680750.0, "prev": None}
    assert res["now"] == clock[0]
    assert cessna["on_ground"] and cessna["rules"] == "VFR"
    assert "1234567" not in json.dumps(res)  # names as on VATSIM, but never the VATSIM ID


def test_views_across_the_date_line_and_the_whole_world(clock):
    v = Vatsim(Feed(), clock=lambda: clock[0])
    across = v.pilots_in(-40, 170, -10, 190)  # Leaflet gives east > 180 after panning across
    assert sorted(p["callsign"] for p in across["pilots"]) == ["ANZ2", "FJI9"]
    assert v.pilots_in(-90, -540, 90, 540)["total"] == 5


def test_feed_is_checked_at_most_every_few_seconds_and_kept_when_vatsim_is_down(clock):
    feed = Feed()
    v = Vatsim(feed, clock=lambda: clock[0])
    v.pilots_in(-90, -180, 90, 180)
    v.pilots_in(0, 0, 10, 10)
    assert len([c for c in feed.calls if "vatsim-data" in c]) == 1
    clock[0] += CHECK_S
    feed.down = True
    assert v.pilots_in(47, -123, 48, -122)["total"] == 2  # previous data, not an error


def test_error_when_vatsim_has_never_answered(clock):
    feed = Feed()
    feed.down = True
    v = Vatsim(feed, clock=lambda: clock[0])
    with pytest.raises(VatsimError):
        v.pilots_in(47, -123, 48, -122)
    n = len(feed.calls)
    clock[0] += 1
    with pytest.raises(VatsimError):  # still an error, without asking VATSIM again yet
        v.pilots_in(47, -123, 48, -122)
    assert len(feed.calls) == n
    clock[0] += 5
    feed.down = False
    assert v.pilots_in(47, -123, 48, -122)["total"] == 2


def test_get_json_handles_gzip(monkeypatch):
    class Resp(io.BytesIO):
        headers = {"Content-Encoding": "gzip"}
        def __enter__(self): return self
        def __exit__(self, *a): pass

    monkeypatch.setattr(vatsim_mod.urllib.request, "urlopen",
                        lambda req, timeout: Resp(gzip.compress(json.dumps({"ok": 1}).encode())))
    assert vatsim_mod._get_json("https://example.invalid") == {"ok": 1}


def test_api(clock):
    feed = Feed()
    logbook = Logbook(":memory:")
    c = TestClient(create_app(TrackerService([], FlightTracker(logbook)), logbook,
                              vatsim=Vatsim(feed, clock=lambda: clock[0])))
    r = c.get("/api/vatsim", params={"south": 47, "west": -123, "north": 48, "east": -122})
    assert [p["callsign"] for p in r.json()["pilots"]] == ["ASA1", "N172SP"]
    feed.down = True
    down = TestClient(create_app(TrackerService([], FlightTracker(logbook)), logbook, vatsim=Vatsim(feed)))
    assert down.get("/api/vatsim", params={"south": 0, "west": 0, "north": 1, "east": 1}).status_code == 503


def test_unchanged_feed_costs_nothing_and_pilots_keep_their_previous_position(clock):
    import copy

    sent = []  # what each request asked for: the If-Modified-Since it sent
    feeds = [copy.deepcopy(FEED)]

    def get_feed(url, since):
        sent.append(since)
        return (None, since) if since == "T1" and len(feeds) == 1 else (copy.deepcopy(feeds[-1]), "T1")

    v = Vatsim(Feed(), clock=lambda: clock[0], get_feed=get_feed)
    first = v.pilots_in(47, -123, 48, -122)
    assert first["pilots"][0]["prev"] is None
    clock[0] += CHECK_S
    assert v.pilots_in(47, -123, 48, -122, since=first["updated"]) == {
        "updated": first["updated"], "now": clock[0], "unchanged": True}
    assert sent == [None, "T1"]  # the second time only asked whether it had changed

    moved = copy.deepcopy(FEED)
    moved["general"]["update_timestamp"] = "2026-12-07T21:59:33Z"
    moved["pilots"][0].update(latitude=47.45, last_updated="2026-12-07T21:59:25Z")
    feeds.append(moved)
    clock[0] += CHECK_S
    asa = v.pilots_in(47, -123, 48, -122, since=first["updated"])["pilots"][0]
    assert asa["lat"] == 47.45 and asa["prev"]["lat"] == 47.4 and asa["prev"]["reported"] == 1796680750.0
    assert v.trails.get("vatsim-ASA1")[-1][2] == 1796680765.0  # trail points carry when they were reported


def test_get_feed_sends_if_modified_since_and_understands_304(monkeypatch):
    import urllib.error

    seen = {}

    def urlopen(req, timeout):
        seen.update(req.headers)
        raise urllib.error.HTTPError(req.full_url, 304, "Not Modified", {}, None)

    monkeypatch.setattr(vatsim_mod.urllib.request, "urlopen", urlopen)
    assert vatsim_mod._get_feed("https://example.invalid", "Tue, 08 Dec 2026 22:01:08 GMT") == (
        None, "Tue, 08 Dec 2026 22:01:08 GMT")
    assert seen["If-modified-since"] == "Tue, 08 Dec 2026 22:01:08 GMT"


def test_planned_cruise_altitude():
    from fstrack.vatsim import _planned_alt
    assert _planned_alt("35000") == 35000
    assert _planned_alt("FL350") == 35000
    assert _planned_alt("F350") == 35000
    assert _planned_alt("350") == 35000
    assert _planned_alt("A045") == 4500
    assert _planned_alt("4500") == 4500
    assert _planned_alt("VFR") is None
    assert _planned_alt("") is None
    assert _planned_alt(None) is None
