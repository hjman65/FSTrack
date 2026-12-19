import json
import os
import time
import urllib.parse

import pytest

from fstrack.sayintentions import LOCAL_URL, SayIntentions

FLIGHT = {"flight_details": {
    "Email": "pilot@example.com", "api_key": "PILOTKEY", "flight_id": 42, "callsign": "ASA1234",
    "cleared_for_takeoff": "16L", "current_airport": "KSEA",
    "current_flight": {"flight_origin": "KSEA", "flight_destination": "KPDX", "flight_plan_route": "BTG J1 OED",
                       "flight_plan_sid": "SUMMA2", "assigned_gate": "N3", "assigned_gate_lat": "47.44",
                       "assigned_gate_lon": "-122.30"},
}}


class FakeSI:
    def __init__(self):
        self.calls = []
        self.flight = FLIGHT
        self.comms = [{"id": 1, "stamp_zulu": "2026-12-14T01:00:00Z", "station_name": "Seattle Ground", "frequency": "121.7",
                       "incoming_message": "ready to taxi", "outgoing_message": "taxi via B to 16L", "is_acars": 0}]

    def __call__(self, url, headers=None, timeout=0):
        if url == LOCAL_URL:
            return self.flight
        name, _, query = url.rpartition("/")[2].partition("?")
        q = dict(urllib.parse.parse_qsl(query))
        self.calls.append((name, q, headers))
        if name == "getCommsHistory":
            since = int(q.get("since_id", 0))
            return {"flight_id": 42, "comm_history": [c for c in self.comms if c["id"] > since]}
        if name == "getTransponder":
            return {"code": "1200", "assigned_code": "4521", "mode": "ALT", "matches_assigned": False}
        if name == "getWX":
            return {"airports": [{"airport": "KSEA", "atis": "Information Bravo...", "metar": "KSEA 140053Z ...",
                                  "active_runway": "16L", "wind_direction": 160, "wind_speed": 8}],
                    "comms": [{"type": "TWR", "freq": "119.9", "callsign": "Seattle Tower", "airport": "KSEA"}]}
        if name == "getAirSpaceFrequencies":
            return {"frequencies": [
                {"type": "APP", "callsign": "Seattle Approach", "frequency": "119.2", "min_altitude_ft": 0, "max_altitude_ft": 10000},
                {"type": "CTR", "callsign": "Seattle Center", "frequency": "128.3", "min_altitude_ft": 10000, "max_altitude_ft": 60000}]}
        return {}


class Clock:
    t = 1000.0

    def __call__(self):
        return self.t


@pytest.fixture
def si():
    fake, clock = FakeSI(), Clock()
    key = {"v": "DEVKEY"}
    s = SayIntentions(dev_key=lambda: key["v"], get_json=fake, read_file=lambda: None, clock=clock,
                      position=lambda: (47.5, -122.3, 6000), airport=lambda c: (47.45, -122.31) if c == "KSEA" else None)
    return s, fake, clock, key


def test_flight_details_without_private_parts(si):
    s, fake, _, _ = si
    st = s.status()
    assert st["running"] and st["flight"]["route"] == "BTG J1 OED" and st["flight"]["gate_lat"] == 47.44
    assert st["flight"]["cleared_for_takeoff"] == "16L"
    text = repr(st)
    assert "PILOTKEY" not in text and "pilot@example.com" not in text


def test_transcript_atis_and_frequencies(si):
    s, fake, clock, _ = si
    st = s.status()
    [c] = st["comms"]
    assert (c["station"], c["pilot"], c["atc"]) == ("Seattle Ground", "ready to taxi", "taxi via B to 16L")
    name, q, headers = fake.calls[0]
    assert q["api_key"] == "PILOTKEY" and headers == {"X-Developer-Key": "DEVKEY"}
    assert st["squawk"]["assigned"] == "4521"
    sea = st["airports"]["KSEA"]
    assert sea["atis"].startswith("Information Bravo") and sea["comms"][0]["freq"] == "119.9" and sea["lat"] == 47.45
    here = [f["callsign"] for f in st["airspace"]["frequencies"] if f["here"]]
    assert here == ["Seattle Approach"]  # at 6,000 ft
    # New messages only are asked for next time
    fake.comms.append({"id": 2, "station_name": "Seattle Tower", "incoming_message": "", "outgoing_message": "cleared for takeoff"})
    clock.t += 10
    st = s.status()
    assert [c["id"] for c in st["comms"]] == [1, 2]
    assert [q.get("since_id") for n, q, _ in fake.calls if n == "getCommsHistory"] == [None, "1"]


def test_no_developer_key_no_online_calls(si):
    s, fake, _, key = si
    key["v"] = ""
    st = s.status()
    assert st["running"] and not st["transcript"] and st["comms"] == [] and fake.calls == []
    with pytest.raises(ValueError):
        s.send_acars("REQUEST PDC")


def test_not_running(si):
    s, fake, _, _ = si
    fake.flight = {}
    assert s.status()["running"] is False


def test_acars(si):
    s, fake, _, _ = si
    s.status()
    assert s.send_acars("  request   pdc  ")["sent"] == "request pdc"
    name, q, _ = fake.calls[-1]
    assert name == "sayAs" and q["channel"] == "ACARS_IN" and q["message"] == "request pdc" and q["message_type"] == "telex"


def test_any_airport_looked_up_and_cached(si):
    s, fake, clock, key = si
    d = s.airport("ksea")
    assert d["problem"] is None and d["atis"].startswith("Information Bravo") and d["active_runway"] == "16L"
    assert d["comms"] == [{"type": "TWR", "freq": "119.9", "callsign": "Seattle Tower"}]
    assert "PILOTKEY" not in repr(d)
    s.airport("KSEA")
    assert len([1 for n, *_ in fake.calls if n == "getWX"]) == 1
    fake.flight = {}  # the flight ended: your account is still known
    clock.t += 200
    assert s.airport("KSEA")["problem"] is None
    key["v"] = ""
    assert s.airport("KSEA")["problem"] == "key"
    with pytest.raises(ValueError):
        s.airport("../x")


def test_airport_lookup_needs_a_flight_first(si):
    s, fake, _, _ = si
    fake.flight = {}
    assert s.airport("KSEA")["problem"] == "flight" and fake.calls == []


def test_airport_frequencies_say_what_each_is_for(si):
    s, fake, clock, _ = si
    get = s._get

    def with_airspace(url, headers=None, timeout=0):
        if "getAirSpaceFrequencies" not in url:
            return get(url, headers=headers, timeout=timeout)
        return {"frequencies": [
            {"type": "TOWER", "callsign": "Seattle Tower", "frequency": "119.9", "airport": "KSEA", "sector": "RWY 16L/34R",
             "min_altitude_ft": 0, "max_altitude_ft": 3000},
            {"type": "CENTER", "callsign": "Seattle Center", "frequency": "128.3", "min_altitude_ft": 18000, "max_altitude_ft": 99999},
            {"type": "TOWER", "callsign": "Boeing Tower", "frequency": "118.3", "airport": "KBFI"}]}
    s._get = with_airspace
    assert s.airport("KSEA")["more"] is True
    clock.t += 2
    d = s.airport("KSEA")
    assert d["more"] is False
    tower, center = d["comms"]  # not the tower of the airport next door
    assert tower["freq"] == "119.9" and tower["sector"] == "RWY 16L/34R" and tower["name"] == "Seattle Tower"
    assert center["type"] == "CENTER" and center["lo"] == 18000


def test_running_asks_nothing_online():
    api = FakeSI()
    clock = Clock()
    si = SayIntentions(dev_key=lambda: "DEV", get_json=api, read_file=lambda: None, clock=clock)
    assert si.running() == {"running": True} and api.calls == []
    api.flight = {}
    clock.t += 10
    assert si.running() == {"running": False}


def test_flight_file_left_behind_is_not_a_flight(tmp_path, monkeypatch):
    path = tmp_path / "SayIntentionsAI" / "flight.json"
    path.parent.mkdir()
    path.write_text(json.dumps(FLIGHT), encoding="utf-8")
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path))

    def client_closed(*_a, **_k):
        raise OSError

    assert SayIntentions(get_json=client_closed).running()["running"]
    old = time.time() - 3600
    os.utime(path, (old, old))
    assert not SayIntentions(get_json=client_closed).running()["running"]


def test_airport_lookup_with_a_typed_account_key():
    fake, asked, keys = FakeSI(), [], {"dev": "DEVKEY", "account": ""}

    def get(url, headers=None, timeout=0):
        asked.append(url)
        return fake(url, headers, timeout)

    phone = SayIntentions(dev_key=lambda: keys["dev"], account_key=lambda: keys["account"], get_json=get, clock=Clock())
    assert phone.airport("KSEA")["problem"] == "account" and not asked
    keys["account"] = "TYPED"
    r = phone.airport("KSEA")
    assert r["atis"] == "Information Bravo..." and r["comms"][0]["freq"] == "119.9"
    assert fake.calls[0][1]["api_key"] == "TYPED" and fake.calls[0][2] == {"X-Developer-Key": "DEVKEY"}
    assert LOCAL_URL not in asked  # there's no SayIntentions client on a phone


def test_frequencies_stay_when_saying_what_they_are_for_needs_a_flight():
    fake, clock = FakeSI(), Clock()

    def get(url, headers=None, timeout=0):
        return {"error": "No active flight could be found."} if "getAirSpaceFrequencies" in url else fake(url, headers, timeout)

    phone = SayIntentions(dev_key=lambda: "D", account_key=lambda: "A", get_json=get, clock=clock, airport=lambda c: (47.45, -122.31))
    first = phone.airport("KSEA")
    clock.t += 2
    again = phone.airport("KSEA")
    assert first["more"] and not again["more"] and again["comms"] == first["comms"] and again["problem"] is None


def test_pdc_defaults(si):
    s, fake, clock, key = si
    s.status()  # loads the ATIS
    assert s.pdc_defaults() == {"callsign": "ASA1234", "origin": "KSEA", "dest": "KPDX", "stand": "N3", "atis": "B"}
    assert s.account_key() == "PILOTKEY"
