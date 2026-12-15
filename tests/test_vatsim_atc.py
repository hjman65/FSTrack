import json
import os

import pytest
from fastapi.testclient import TestClient

from fstrack.logbook import Logbook
from fstrack.server import create_app
from fstrack.service import TrackerService
from fstrack.tracker import FlightTracker
from fstrack.vatsim import Vatsim, VatsimError
from fstrack.vatsim_atc import DATA_MAX_AGE_S, AirspaceData, VatsimATC, build_atc_map, parse_vatspy

VATSPY = """\
; comment
[Countries]
United States|K|Center
[Airports]
KSEA|Seattle-Tacoma Intl|47.449|-122.309|SEA|KZSE|0
KBFI|Boeing Field|47.53|-122.302|BFI|KZSE|0
KPDX|Portland Intl|45.589|-122.597|PDX|KZSE|0
EGLL|London Heathrow|51.4775|-0.4614||EGTT|0
[FIRs]
KZSE|Seattle|SEA|KZSE
EGTT|London|LON|EGTT
EGTT-S|London ACC (South)|LON_S|EGTT-S
EGPX|Scottish|SCO|EGPX
[UIRs]
EURW|Eurocontrol West|EGTT,EGPX
[IDL]
1|-180|90
"""


def square(lon, lat, size=1.0):
    return {"type": "MultiPolygon", "coordinates": [[[[lon, lat], [lon + size, lat], [lon + size, lat + size],
                                                       [lon, lat + size], [lon, lat]]]]}


FIRS = {"type": "FeatureCollection", "features": [
    {"type": "Feature", "properties": {"id": "KZSE", "label_lat": "47.0", "label_lon": "-120.0"}, "geometry": square(-125, 45, 6)},
    {"type": "Feature", "properties": {"id": "EGTT"}, "geometry": square(-3, 50, 4)},
    {"type": "Feature", "properties": {"id": "EGTT-S"}, "geometry": square(-2, 50, 1.123456789)},
    {"type": "Feature", "properties": {"id": "EGPX"}, "geometry": square(-6, 55, 4)},
]}
TRACONS = {"type": "FeatureCollection", "features": [
    {"type": "Feature", "properties": {"id": "S46", "prefix": ["SEA"], "name": "Seattle Approach"}, "geometry": square(-123, 47, 1)},
    {"type": "Feature", "properties": {"id": "S46D", "prefix": ["SEA"], "suffix": "DEP", "name": "Seattle Departure"},
     "geometry": square(-123, 47, 0.5)},
    {"type": "Feature", "properties": {"id": "S46N", "prefix": ["SEA_N"], "name": "Seattle North"}, "geometry": square(-123, 48, 0.5)},
    # SimAware's file has one FeatureCollection nested inside the collection: it still counts.
    {"type": "FeatureCollection", "features": [
        {"type": "Feature", "properties": {"id": "PDX", "prefix": ["P80", "PDX"], "name": "Portland Approach"},
         "geometry": square(-123, 45, 1)}]},
]}


def ctl(callsign, facility, freq="118.000", info="", code=""):
    return {"callsign": callsign, "name": "", "facility": facility, "frequency": freq, "info": info, "atis_code": code,
            "online_since": "2026-12-07T20:00:00Z"}


def files():
    return {"VATSpy.dat": VATSPY.encode(), "Boundaries.geojson": json.dumps(FIRS).encode(),
            "TRACONBoundaries.geojson": json.dumps(TRACONS).encode()}


class Downloads:
    def __init__(self):
        self.calls, self.down = [], False

    def __call__(self, url):
        self.calls.append(url)
        if self.down:
            raise VatsimError("offline")
        return files()[url.rsplit("/", 1)[-1]]


@pytest.fixture
def data():
    return AirspaceData(None, download=Downloads()).get()


def where(result, callsign):
    for f in result["areas"]["features"]:
        if any(c["callsign"] == callsign for c in f["properties"]["controllers"]):
            return f["properties"]["kind"], f["properties"]["id"]
    for c in result["circles"]:
        if any(x["callsign"] == callsign for x in c["controllers"]):
            return "circle", c["icao"]
    for a in result["airports"]:
        if any(x["callsign"] == callsign for x in a["controllers"]):
            return "airport", a["icao"]
    return None


def test_parse_vatspy():
    d = parse_vatspy(VATSPY)
    assert d["airports_icao"]["KSEA"]["lat"] == 47.449 and d["airports_code"]["SEA"]["icao"] == "KSEA"
    assert d["fir_by_prefix"]["LON_S"] == ("EGTT-S", "London ACC (South)")
    assert d["uirs"]["EURW"] == ("Eurocontrol West", ["EGTT", "EGPX"])


def test_centre_and_fss_find_their_fir(data):
    r = build_atc_map(data, [ctl("SEA_CTR", "CTR"), ctl("KZSE_CTR", "CTR"), ctl("LON_S_CTR", "CTR"),
                             ctl("LON_CTR", "CTR"), ctl("EGTT_CTR", "CTR")])
    assert where(r, "SEA_CTR") == where(r, "KZSE_CTR") == ("fir", "KZSE")  # by prefix and by ICAO
    assert where(r, "LON_S_CTR") == ("fir", "EGTT-S")  # the longer prefix wins
    assert where(r, "LON_CTR") == where(r, "EGTT_CTR") == ("fir", "EGTT")
    seattle = [f for f in r["areas"]["features"] if f["properties"]["id"] == "KZSE"]
    assert len(seattle) == 1 and [c["callsign"] for c in seattle[0]["properties"]["controllers"]] == ["KZSE_CTR", "SEA_CTR"]
    assert seattle[0]["properties"]["label"] == [47.0, -120.0] and seattle[0]["properties"]["name"] == "Seattle"


def test_uir_covers_all_its_firs(data):
    r = build_atc_map(data, [ctl("EURW_FSS", "FSS")])
    assert sorted(f["properties"]["id"] for f in r["areas"]["features"]) == ["EGPX", "EGTT"]
    assert {f["properties"]["name"] for f in r["areas"]["features"]} == {"Eurocontrol West"}


def test_approach_uses_tracons_then_circles(data):
    r = build_atc_map(data, [ctl("SEA_APP", "APP"), ctl("SEA_DEP", "APP"), ctl("SEA_N_APP", "APP"),
                             ctl("P80_APP", "APP"), ctl("BFI_APP", "APP")])
    assert where(r, "SEA_APP") == ("tracon", "S46")
    assert where(r, "SEA_DEP") == ("tracon", "S46D")  # matching suffix wins
    assert where(r, "SEA_N_APP") == ("tracon", "S46N")  # longest prefix wins
    assert where(r, "P80_APP") == ("tracon", "PDX")  # from the nested collection
    assert where(r, "BFI_APP") == ("circle", "KBFI") and r["circles"][0]["radius_nm"] == 30


def test_local_positions_and_atis_go_to_the_airport(data):
    r = build_atc_map(data, [ctl("KSEA_TWR", "TWR", "119.900"), ctl("SEA_GND", "GND", "121.700"),
                             ctl("KSEA_ATIS", "ATIS", "118.000", "Information K...", "K"),
                             ctl("SEA_DEL", "DEL"), ctl("ZZZZ_TWR", "TWR"), ctl("NOWHERE_CTR", "CTR")])
    [sea] = r["airports"]
    assert sea["icao"] == "KSEA" and sea["name"] == "Seattle-Tacoma Intl"
    assert [c["callsign"] for c in sea["controllers"]] == ["KSEA_TWR", "SEA_GND", "SEA_DEL", "KSEA_ATIS"]
    assert sea["controllers"][-1]["atis_code"] == "K"
    assert r["unplaced"] == ["NOWHERE_CTR", "ZZZZ_TWR"]


def test_coordinates_are_rounded(data):
    r = build_atc_map(data, [ctl("LON_S_CTR", "CTR")])
    ring = r["areas"]["features"][0]["geometry"]["coordinates"][0][0]
    assert ring[1] == [-0.8765, 50.0]  # -2 + 1.123456789, to 4 places


def test_files_are_cached_on_disk_and_refreshed_weekly(tmp_path):
    clock = [1_000_000.0]
    dl = Downloads()
    AirspaceData(tmp_path, download=dl, clock=lambda: clock[0]).get()
    assert len(dl.calls) == 3 and (tmp_path / "VATSpy.dat").exists()
    AirspaceData(tmp_path, download=dl, clock=lambda: clock[0]).get()  # e.g. after a restart
    assert len(dl.calls) == 3
    for f in tmp_path.iterdir():
        os.utime(f, (clock[0] - DATA_MAX_AGE_S - 1,) * 2)
    dl.down = True  # out of date and GitHub is unreachable: the old copy still works
    assert "KSEA" in AirspaceData(tmp_path, download=dl, clock=lambda: clock[0]).get()["airports_icao"]
    dl.down = False
    AirspaceData(tmp_path, download=dl, clock=lambda: clock[0]).get()
    assert len(dl.calls) == 3 + 3 + 3  # three failed attempts, then three fresh downloads


def test_no_data_and_no_network_is_an_error_without_retrying_every_request():
    clock = [1000.0]
    dl = Downloads()
    dl.down = True
    d = AirspaceData(None, download=dl, clock=lambda: clock[0])
    with pytest.raises(VatsimError):
        d.get()
    n = len(dl.calls)
    with pytest.raises(VatsimError):
        d.get()
    assert len(dl.calls) == n


def test_api():
    feed = {"general": {"update_timestamp": "T1"}, "pilots": [],
            "controllers": [{"callsign": "SEA_APP", "facility": 5, "frequency": "119.200", "name": "Real Name",
                             "cid": 1234567, "text_atis": ["Seattle Approach", None]},
                            {"callsign": "KSEA_OBS", "facility": 0, "frequency": "199.998"}],
            "atis": [{"callsign": "KSEA_ATIS", "facility": 4, "frequency": "118.000", "atis_code": "K",
                      "text_atis": ["INFO K"]}]}
    logbook = Logbook(":memory:")
    vatsim = Vatsim(lambda url: {"data": {"v3": []}} if "status" in url else feed)
    atc = VatsimATC(vatsim, AirspaceData(None, download=Downloads()))
    c = TestClient(create_app(TrackerService([], FlightTracker(logbook)), logbook, vatsim=vatsim, vatsim_atc=atc))
    r = c.get("/api/vatsim/atc").json()
    assert r["updated"] == "T1"
    [area] = r["areas"]["features"]
    assert area["properties"]["controllers"][0]["info"] == "Seattle Approach"
    assert [c["callsign"] for c in r["airports"][0]["controllers"]] == ["KSEA_ATIS"]
    assert area["properties"]["controllers"][0]["name"] == "Real Name"  # as VATSIM maps show it
    assert "1234567" not in json.dumps(r)  # but never the VATSIM ID; and no observers

    down = Downloads()
    down.down = True
    broken = VatsimATC(vatsim, AirspaceData(None, download=down))
    c2 = TestClient(create_app(TrackerService([], FlightTracker(logbook)), logbook, vatsim=vatsim, vatsim_atc=broken))
    assert c2.get("/api/vatsim/atc").status_code == 503


def test_one_airports_controllers_and_atis():
    feed = {"general": {"update_timestamp": "T1"}, "pilots": [],
            "controllers": [{"callsign": cs, "facility": fac, "frequency": "118.000"} for cs, fac in
                            [("SEA_CTR", 6), ("SEA_APP", 5), ("SEA_TWR", 4), ("SEA_GND", 3), ("PDX_APP", 5), ("LON_CTR", 6)]],
            "atis": [{"callsign": "KSEA_ATIS", "facility": 4, "frequency": "118.000", "atis_code": "K", "text_atis": ["INFO K"]}]}
    atc = VatsimATC(Vatsim(lambda url: {"data": {"v3": []}} if "status" in url else feed), AirspaceData(None, download=Downloads()))
    sea = atc.airport("ksea")
    assert [c["callsign"] for c in sea["controllers"]] == ["SEA_GND", "SEA_TWR", "SEA_APP", "SEA_CTR"]
    assert [a["info"] for a in sea["atis"]] == ["INFO K"]
    # Next door: none of its own, but under the same approach and center.
    bfi = atc.airport("KBFI", (47.53, -122.302))
    assert [c["callsign"] for c in bfi["controllers"]] == ["SEA_APP", "SEA_CTR"] and bfi["atis"] == []
    assert atc.airport("ZZZZ")["controllers"] == []
