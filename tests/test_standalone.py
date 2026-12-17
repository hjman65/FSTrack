"""The Android app's standalone API must answer like the PC server does."""

import json

import pytest
from fastapi.testclient import TestClient

from fstrack.diagrams import DiagramStore
from fstrack.logbook import Logbook
from fstrack.navdata import NavData
from fstrack.plan import PlanManager, Settings
from fstrack.server import create_app
from fstrack.service import TrackerService
from fstrack.standalone import StandaloneApi
from fstrack.tracker import FlightTracker
from fstrack.vatsim import Vatsim
from fstrack.weather import Weather
from tests.test_vatsim import Feed
from tests.test_weather_diagrams import OSM, FakeRadar, FakeTiles, airports, fake_get  # noqa: F401 - airports is a fixture

BOX = "south=47&west=-123&north=48&east=-122"


@pytest.fixture
def both(tmp_path, airports):  # noqa: F811
    """The PC server and the standalone API over the same (fake) data sources."""
    settings = Settings(tmp_path / "settings.json")
    plans = PlanManager(tmp_path, settings)
    weather = Weather(fake_get([]), radar=FakeRadar())
    vatsim = Vatsim(Feed(), clock=lambda: 1000.0)  # fixed: answers carry the server time
    diagrams = DiagramStore(tmp_path / "d", airports, fetch=lambda q: OSM, tiles=FakeTiles(), background=False)
    navdata = NavData(None, nav_dirs=[], download=False)
    logbook = Logbook(":memory:")
    pc = TestClient(create_app(TrackerService([], FlightTracker(logbook), plans), logbook, plans=plans,
                               settings=settings, airports=airports, weather=weather, diagrams=diagrams,
                               vatsim=vatsim, navdata=navdata))
    phone = StandaloneApi(tmp_path / "phone", airports=airports, weather=weather, vatsim=vatsim,
                          diagrams=diagrams, plans=plans, settings=settings, navdata=navdata)
    return pc, phone


def call(api, method, url, body=None):
    path, _, query = url.partition("?")
    status, ctype, text, headers = api.handle(method, path, query, json.dumps(body) if body is not None else None)
    return status, (json.loads(text) if ctype == "application/json" else text), headers


@pytest.mark.parametrize("url", [
    f"/api/runways?{BOX}", f"/api/diagrams?{BOX}", "/api/airports/KSEA", "/api/airports/ksea", "/api/airports/ZZZZ",
    "/api/wx/radar", "/api/wx/radar?have=3600", f"/api/wx/metars?{BOX}", "/api/wx/sigmets", f"/api/vatsim?{BOX}",
    "/api/settings", "/api/plan", "/api/simbrief/dispatch", "/api/airports/KSEA/diagram", "/api/airports/ZZZZ/diagram",
    "/api/trail/vatsim-ASA1", "/api/trail/vatsim-NOBODY",
    "/api/vatsim/route/ASA1", "/api/vatsim/route/NOBODY",
])
def test_same_answers_as_the_pc(both, url):
    pc, phone = both
    if url.startswith(("/api/trail/", "/api/vatsim/route/")):  # both start with the feed's first fetch
        pc.get(f"/api/vatsim?{BOX}")
    r = pc.get(url)
    status, body, _ = call(phone, "GET", url)
    assert status == r.status_code
    if status == 200:
        assert body == r.json()


def test_settings_and_plan_changes(both):
    pc, phone = both
    status, body, _ = call(phone, "PUT", "/api/settings", {"simbrief_user": " pilot1 ", "weight_unit": "lb"})
    assert status == 200 and body["simbrief_user"] == "pilot1"
    assert pc.get("/api/settings").json()["weight_unit"] == "lb"  # same Settings, saved
    assert call(phone, "DELETE", "/api/plan")[1] == {"cleared": True}
    assert call(phone, "GET", "/api/plan/ofp")[0] == 404


def test_status_looks_like_a_live_snapshot_without_a_sim(both):
    pc, phone = both
    status, body, _ = call(phone, "GET", "/api/status")
    live = pc.get("/api/status").json()
    assert status == 200 and set(live) <= set(body)
    assert set(live["flight"]) == set(body["flight"]) and set(live["update"]) <= set(body["update"])
    assert body["standalone"] and not body["connected"] and body["telemetry"] is None
    assert call(phone, "GET", "/api/flights")[1] == []  # no logbook on the phone


def test_errors(both):
    _, phone = both
    assert call(phone, "GET", "/api/nope")[0] == 404
    assert call(phone, "POST", "/api/settings")[0] == 405
    assert call(phone, "GET", "/api/runways?south=x")[0] == 422
    assert call(phone, "PUT", "/api/settings")[0] == 200  # no body: nothing changes
    status = phone.handle("PUT", "/api/settings", "", "{not json")[0]
    assert status == 400


def test_ofp_page_is_sandboxed(both, monkeypatch):
    _, phone = both
    monkeypatch.setattr(phone.plans, "get", lambda: ({"ofp_id": "1"}, "<pre>OFP</pre>"))
    status, ctype, text, headers = phone.handle("GET", "/api/plan/ofp")
    assert status == 200 and ctype == "text/html" and "<pre>OFP</pre>" in text
    assert headers["Content-Security-Policy"].startswith("sandbox")


def test_builds_its_own_sources(tmp_path, monkeypatch):
    from fstrack import airports as airports_mod

    monkeypatch.setattr(airports_mod.AirportDB, "load_async", lambda self: None)  # no download in tests
    api = StandaloneApi(str(tmp_path / "data"))
    assert (tmp_path / "data").is_dir()
    assert api.handle("GET", "/api/settings")[0] == 200


def test_sayintentions_keys_are_kept_but_never_shown(both):
    _, phone = both
    assert call(phone, "GET", "/api/sayintentions/airport/KSEA")[1]["problem"] == "key"
    status, body, _ = call(phone, "PUT", "/api/settings", {"sayintentions_dev_key": " DEV "})
    assert status == 200 and body["sayintentions_key_set"] and not body["sayintentions_account_set"]
    assert call(phone, "GET", "/api/sayintentions/airport/KSEA")[1]["problem"] == "account"
    body = call(phone, "PUT", "/api/settings", {"sayintentions_account_key": "ACCOUNT"})[1]
    assert body["sayintentions_account_set"] and "ACCOUNT" not in json.dumps(body) and "DEV" not in json.dumps(body)
    assert phone.settings.get()["sayintentions_dev_key"] == "DEV"
    assert call(phone, "GET", "/api/sayintentions/airport/nonsense")[0] == 400
