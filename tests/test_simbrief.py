import io
import json
import math
import sqlite3
import urllib.error
from dataclasses import replace
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from fstrack import simbrief
from fstrack.airports import AirportDB
from fstrack.logbook import Logbook
from fstrack.models import haversine_nm
from fstrack.plan import PlanManager, Settings
from fstrack.route import progress
from fstrack.server import create_app
from fstrack.service import TrackerService
from fstrack.sources import DemoSource
from fstrack.tracker import FlightTracker

from .test_tracker import Flight, full_flight

FIXTURE = Path(__file__).parent / "fixtures" / "simbrief_ksea_kpdx.json"


@pytest.fixture
def raw():
    return json.loads(FIXTURE.read_text())


@pytest.fixture
def plans(tmp_path, raw):
    settings = Settings(tmp_path / "settings.json")
    settings.update({"simbrief_user": "somepilot"})
    seen = []

    def fake_fetch(user):
        seen.append(user)
        return raw

    pm = PlanManager(tmp_path, settings, fetch=fake_fetch)
    pm.seen = seen
    return pm


# ------------------------------------------------------------------ parsing
def test_parse_ofp(raw):
    p = simbrief.parse_ofp(raw)
    assert p["ofp_id"] == "987654321"
    assert p["callsign"] == "ASA1234"
    assert p["origin"]["icao"] == "KSEA" and p["origin"]["plan_rwy"] == "16L"
    assert p["destination"]["icao"] == "KPDX"
    assert p["alternate"]["icao"] == "KEUG"
    assert p["units"] == "lb"
    assert p["fuel_kg"]["block"] == pytest.approx(14000 / 2.20462, abs=0.1)
    assert p["est_block_s"] == 3300
    idents = [f["ident"] for f in p["fixes"]]
    assert idents[0] == "KSEA" and idents[-1] == "KPDX" and "TOD" in idents
    cums = [f["cum_nm"] for f in p["fixes"]]
    assert cums == sorted(cums) and cums[-1] == pytest.approx(112.3, abs=0.5)
    assert p["pdf_url"] == "https://www.simbrief.com/ofp/flightplans/KSEAKPDX_PDF_1796500000.pdf"
    assert "BLOCK FUEL" in simbrief.ofp_html(raw)


def test_parse_handles_single_fix_and_missing_blocks(raw):
    raw["navlog"] = {"fix": raw["navlog"]["fix"][0]}  # one fix comes back as an object, not a list
    for k in ("fuel", "times", "files", "alternate", "atc", "text"):
        raw.pop(k)
    raw["params"]["units"] = "kgs"
    p = simbrief.parse_ofp(raw)
    assert [f["ident"] for f in p["fixes"]] == ["KSEA", "TOC", "KPDX"]
    assert p["callsign"] == "ASA1234"  # falls back to airline + flight number
    assert p["fuel_kg"]["block"] is None and p["pdf_url"] is None and p["alternate"] is None
    assert simbrief.ofp_html(raw) is None


def test_parse_rejects_plan_without_airports(raw):
    raw.pop("destination")
    with pytest.raises(simbrief.SimBriefError):
        simbrief.parse_ofp(raw)


def test_fetch_reports_simbrief_error(monkeypatch):
    def fake_urlopen(req, timeout):
        assert "username=nobody" in req.full_url and "json=1" in req.full_url
        body = io.BytesIO(json.dumps({"fetch": {"status": "Error: Unknown UserID"}}).encode())
        raise urllib.error.HTTPError(req.full_url, 400, "Bad Request", {}, body)

    monkeypatch.setattr(simbrief.urllib.request, "urlopen", fake_urlopen)
    with pytest.raises(simbrief.SimBriefError, match="Unknown UserID"):
        simbrief.fetch_ofp("nobody")


def test_fetch_uses_userid_for_numbers(monkeypatch, raw):
    urls = []

    def fake_urlopen(req, timeout):
        urls.append(req.full_url)
        return io.BytesIO(json.dumps(raw).encode())

    monkeypatch.setattr(simbrief.urllib.request, "urlopen", fake_urlopen)
    simbrief.fetch_ofp(" 123456 ")
    assert "userid=123456" in urls[0]
    with pytest.raises(simbrief.SimBriefError, match="Settings"):
        simbrief.fetch_ofp("  ")


def test_destination_time_zone(raw):
    def offset(times=None, dest=None):
        r = {**raw, "times": {**raw["times"], **(times or {})}, "destination": {**raw["destination"], **(dest or {})}}
        return simbrief.parse_ofp(r)["dest_utc_offset_h"]

    assert offset({"dest_timezone": "-10"}) == -10
    assert offset({"dest_timezone": "5.5"}) == 5.5
    assert offset({"dest_timezone": "0"}) == 0
    assert offset(dest={"timezone": "-8"}) == -8
    assert offset() is None and offset({"dest_timezone": "999"}) is None


def test_dispatch_url():
    assert simbrief.dispatch_url("KSEA", "B738") == "https://www.simbrief.com/system/dispatch.php?orig=KSEA&type=B738"
    assert simbrief.dispatch_url() == "https://www.simbrief.com/system/dispatch.php"


# ----------------------------------------------------------------- progress
def test_route_progress(raw):
    fixes = simbrief.parse_ofp(raw)["fixes"]
    rivrs = next(f for f in fixes if f["ident"] == "RIVRS")
    p = progress(fixes, rivrs["lat"] - 0.05, rivrs["lon"], 300, now=1000.0)
    assert p["next"]["ident"] == "COWLZ"
    assert p["to_go_nm"] == pytest.approx(fixes[-1]["cum_nm"] - p["along_nm"], abs=0.2)
    assert p["tod_nm"] > 0 and not p["off_route"]
    assert p["dest_eta"] == pytest.approx(1000 + p["to_go_nm"] / 300 * 3600, abs=1)
    # 20 NM east of the route, mid-flight: off route
    off = progress(fixes, rivrs["lat"], rivrs["lon"] + 0.5, 300, now=0)
    assert off["off_route"] and off["xtk_nm"] > 15
    # Slow on the ground: no ETA, not "off route"
    gnd = progress(fixes, fixes[0]["lat"], fixes[0]["lon"], 10, now=0, airborne=False)
    assert gnd["dest_eta"] is None and not gnd["off_route"]


def test_progress_over_the_date_line():
    """Haneda to Honolulu: past 180° the flight goes on to the next fixes, in both directions."""
    pts = [("RJTT", 35.55, 139.78), ("30N160E", 30.0, 160.0), ("29N170E", 29.0, 170.0), ("28N180E", 28.0, 180.0),
           ("25N170W", 25.0, -170.0), ("PHNL", 21.32, -157.92)]

    def route(points):
        cum, out = 0.0, []
        for i, (ident, lat, lon) in enumerate(points):
            cum += haversine_nm(*points[i - 1][1:], lat, lon) if i else 0
            out.append({"ident": ident, "lat": lat, "lon": lon, "cum_nm": cum})
        return out

    fixes = route(pts)
    # past 28N180E
    p = progress(fixes, 26.9, -176.0, 500, now=0, start_leg=2)
    assert p["next"]["ident"] == "25N170W" and not p["off_route"]
    assert p["to_go_nm"] == pytest.approx(haversine_nm(26.9, -176, 25, -170) + haversine_nm(25, -170, 21.32, -157.92), abs=3)
    before = progress(fixes, 28.2, 178.0, 500, now=0, start_leg=2)
    assert before["next"]["ident"] == "28N180E" and before["to_go_nm"] > p["to_go_nm"]
    back = progress(route(pts[::-1]), 28.2, 178.0, 500, now=0, start_leg=1)
    assert back["next"]["ident"] == "29N170E"


def test_progress_on_a_long_ocean_leg():
    """The middle of the great circle between two far fixes is on the route, and halfway."""
    a, b = {"ident": "A", "lat": 45.0, "lon": 170.0, "cum_nm": 0.0}, {"ident": "B", "lat": 45.0, "lon": -160.0}
    b["cum_nm"] = haversine_nm(45, 170, 45, -160)
    mid = math.degrees(math.atan(1 / math.cos(math.radians(15))))
    p = progress([a, b], mid, -175.0, 480, now=0)
    assert p["xtk_nm"] < 0.5 and p["along_nm"] == pytest.approx(b["cum_nm"] / 2, abs=1)


def test_progress_started_mid_flight():
    """FSTrack restarted on the way, some miles off the route: not back at the first leg."""
    fixes = [{"ident": str(i), "lat": 30.0, "lon": 140.0 + 5 * i, "cum_nm": 260.0 * i} for i in range(6)]
    assert progress(fixes, 30.2, 157.0, 480, now=0, start_leg=None)["next"]["ident"] == "4"


# ------------------------------------------------------------ plan manager
def test_plan_manager_import_persist_and_match(plans, tmp_path):
    plan = plans.import_latest()
    assert plans.seen == ["somepilot"]
    assert plans.settings.get()["weight_unit"] == "lb"  # adopted from the plan
    assert plans.match_origin(47.45, -122.31)["ofp_id"] == plan["ofp_id"]
    assert plans.match_origin(45.58, -122.60) is None
    reloaded = PlanManager(tmp_path, plans.settings)
    summary = reloaded.summary()
    assert summary["callsign"] == "ASA1234"
    assert (summary["sched_out"], summary["sched_in"], summary["est_block_s"]) == (1796503600, 1796506900, 3300)
    reloaded.clear()
    assert PlanManager(tmp_path, plans.settings).summary() is None


def test_settings_validation(tmp_path):
    s = Settings(tmp_path / "s.json")
    out = s.update({"simbrief_user": "  " + "x" * 100, "weight_unit": "stone", "evil": 1})
    assert out["simbrief_user"] == "x" * 64 and out["weight_unit"] is None and "evil" not in out
    assert Settings(tmp_path / "s.json").get()["simbrief_user"] == "x" * 64


# ------------------------------------------------------- tracker + logbook
def test_flight_linked_to_plan_with_fuel(plans):
    plans.import_latest()
    tracker = FlightTracker(Logbook(":memory:"), None, plans)
    f = Flight(start=(47.4502, -122.3088))
    f.t = replace(f.t, fuel_kg=6000.0)
    full_flight(tracker, f)
    [row] = tracker.logbook.list_flights()
    assert row["plan_id"] == "987654321" and row["callsign"] == "ASA1234"
    assert row["fuel_off_kg"] == 6000.0 and row["fuel_on_kg"] == 6000.0
    detail = tracker.logbook.get_flight(row["id"])
    assert detail["plan"]["destination"]["icao"] == "KPDX"
    assert "BLOCK FUEL" in tracker.logbook.get_plan("987654321")[1]


def test_flight_elsewhere_not_linked(plans):
    plans.import_latest()
    tracker = FlightTracker(Logbook(":memory:"), None, plans)
    full_flight(tracker, Flight(start=(33.94, -118.40)))
    assert tracker.logbook.list_flights()[0]["plan_id"] is None


def test_old_logbook_is_migrated(tmp_path):
    db = tmp_path / "logbook.db"
    con = sqlite3.connect(db)
    con.execute("CREATE TABLE flights (id INTEGER PRIMARY KEY AUTOINCREMENT, status TEXT NOT NULL, sim TEXT NOT NULL,"
                " aircraft TEXT, dep_ident TEXT, dep_name TEXT, dep_lat REAL, dep_lon REAL, arr_ident TEXT,"
                " arr_name TEXT, arr_lat REAL, arr_lon REAL, block_off REAL, takeoff REAL, landing REAL,"
                " block_on REAL, distance_nm REAL DEFAULT 0, max_alt_ft REAL DEFAULT 0, landing_vs_fpm REAL,"
                " landings INTEGER DEFAULT 0, notes TEXT)")
    con.execute("INSERT INTO flights (status, sim, dep_ident) VALUES ('complete', 'msfs', 'KSEA')")
    con.commit()
    con.close()
    lb = Logbook(db)
    [row] = lb.list_flights()
    assert row["dep_ident"] == "KSEA" and row["plan_id"] is None and "fuel_on_kg" in row


# ------------------------------------------------------------------ server
def test_api(plans, tmp_path):
    airports = AirportDB(tmp_path / "airports.csv")
    airports.load_rows(
        [{"ident": "KSEA", "type": "large_airport", "name": "Seattle Tacoma", "latitude_deg": "47.4502",
          "longitude_deg": "-122.3088", "iata_code": "SEA", "elevation_ft": "433"}],
        [{"airport_ident": "KSEA", "le_ident": "16L", "he_ident": "34R", "length_ft": "11901", "width_ft": "150",
          "surface": "CON", "lighted": "1", "closed": "0", "le_latitude_deg": "47.4638", "le_longitude_deg": "-122.308",
          "he_latitude_deg": "47.4312", "he_longitude_deg": "-122.308"}],
        [{"airport_ident": "KSEA", "type": "TWR", "description": "TOWER", "frequency_mhz": "119.9"}],
    )
    logbook = Logbook(":memory:")
    service = TrackerService([DemoSource()], FlightTracker(logbook, airports, plans), plans)
    client = TestClient(create_app(service, logbook, None, plans, plans.settings, airports))
    with client:
        assert client.get("/api/plan").status_code == 404
        assert client.put("/api/settings", json={"simbrief_user": "otherpilot"}).json()["simbrief_user"] == "otherpilot"
        r = client.post("/api/simbrief/import")
        assert r.status_code == 200 and r.json()["callsign"] == "ASA1234"
        assert plans.seen[-1] == "otherpilot"
        plan = client.get("/api/plan").json()
        assert plan["has_ofp"] and len(plan["fixes"]) == 7

        ofp = client.get("/api/plan/ofp")
        assert "BLOCK FUEL" in ofp.text and "sandbox" in ofp.headers["content-security-policy"]

        sea = client.get("/api/airports/sea").json()
        assert sea["ident"] == "KSEA" and sea["runways"][0]["le"] == "16L" and sea["freqs"][0]["mhz"] == 119.9
        assert client.get("/api/airports/ZZZZ").status_code == 404
        rw = client.get("/api/runways", params={"south": 47, "west": -123, "north": 48, "east": -122}).json()
        assert [r["le"] for r in rw] == ["16L"]
        assert client.get("/api/runways", params={"south": 0, "west": 0, "north": 1, "east": 1}).json() == []

        assert client.get("/api/simbrief/dispatch").json()["url"].startswith("https://www.simbrief.com/system/dispatch.php")
        assert client.delete("/api/plan").json() == {"cleared": True}
        assert client.get("/api/plan").status_code == 404


def test_import_error_is_shown(tmp_path):
    def boom(user):
        raise simbrief.SimBriefError("Error: Unknown UserID")

    settings = Settings(tmp_path / "s.json")
    pm = PlanManager(tmp_path, settings, fetch=boom)
    logbook = Logbook(":memory:")
    client = TestClient(create_app(TrackerService([], FlightTracker(logbook)), logbook, None, pm, settings))
    r = client.post("/api/simbrief/import")
    assert r.status_code == 400 and r.json()["detail"] == "Error: Unknown UserID"


def test_off_route_progress_stays_on_its_leg(raw):
    """Well off the route, the nearest leg further on isn't taken for where you are: progress waits
    on the leg you left until you're back on the route."""
    fixes = simbrief.parse_ofp(raw)["fixes"]
    i = next(n for n, f in enumerate(fixes) if f["ident"] == "BTG")
    btg = fixes[i]
    off = progress(fixes, btg["lat"], btg["lon"] + 0.4, 300, now=0, start_leg=0)
    assert off["leg"] <= 1 and off["off_route"]
    back = progress(fixes, btg["lat"], btg["lon"], 300, now=0, start_leg=off["leg"])
    assert back["leg"] >= i - 1 and not back["off_route"]
