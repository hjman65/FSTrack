import json

import pytest
from fastapi.testclient import TestClient

from fstrack import importer
from fstrack.hangar import AlreadyThere, Hangar, HangarError
from fstrack.logbook import Logbook
from fstrack.server import create_app
from fstrack.service import TrackerService
from fstrack.tracker import FlightTracker

from .test_tracker import Flight, run


@pytest.fixture
def book():
    return Logbook(":memory:")


def fly(book, aircraft, registration=None, n=1, **kw):
    return [book.create_flight(**{"sim": "msfs", "status": "complete", "aircraft": aircraft, "registration": registration, **kw})
            for _ in range(n)]


def keys(hangar):
    return {(x["aircraft"], x["registration"]): x["flights"] for x in hangar.list()}


def test_flown_and_added(book):
    h = Hangar(book)
    fly(book, "B738", "N549AS", 2)
    fly(book, None)
    x = h.add(" a20n ", "d-aina ", "  Lufthansa  neo ")
    assert x == {"aircraft": "A20N", "registration": "D-AINA", "name": "Lufthansa neo", "flights": 0}
    assert keys(h) == {("", ""): 1, ("A20N", "D-AINA"): 0, ("B738", "N549AS"): 2}
    with pytest.raises(AlreadyThere):
        h.add("B738", "n549as")
    with pytest.raises(HangarError):
        h.add("  ", "N1")
    assert keys(Hangar(book)) == keys(h)  # saved


def test_remove_only_without_flights(book):
    h = Hangar(book)
    fly(book, "B738", "N549AS")
    h.add("C172", "N1")
    h.remove("C172", "N1")
    with pytest.raises(HangarError):
        h.remove("B738", "N549AS")
    assert keys(h) == {("B738", "N549AS"): 1}


def test_edit_changes_flights_and_later_ones(book):
    h = Hangar(book)
    [a] = fly(book, "B77L", "N705DN")
    [other] = fly(book, "B77L", "N706DN")
    h.edit("B77L", "N705DN", "b772", "N866DA", "Ship 7001")
    f = book.get_flight(a)
    assert (f["aircraft"], f["registration"]) == ("B772", "N866DA")
    assert book.get_flight(other)["aircraft"] == "B77L"
    assert h.resolve("B77L", "N705DN") == ("B772", "N866DA") and h.resolve("B77L", "N706DN") == ("B77L", "N706DN")
    h.edit("B772", "N866DA", "B772", "N867DA", "Ship 7002")  # corrected again: follows
    assert Hangar(book).resolve("B77L", "N705DN") == ("B772", "N867DA")
    h.edit("B772", "N867DA", "B77L", "N705DN")  # and back to what it was
    assert h.resolve("B77L", "N705DN") == ("B77L", "N705DN")
    assert keys(h) == {("B77L", "N705DN"): 1, ("B77L", "N706DN"): 1}


def test_not_remembered(book):
    h = Hangar(book)
    fly(book, "B738", "N1")
    h.edit("B738", "N1", "B738", "N2", remember=False)
    fly(book, "A320", "N3", notes="Imported from volanta.csv")  # the sim never reported this one
    h.edit("A320", "N3", "A20N", "N3")
    h.add("C172", "N4")
    h.edit("C172", "N4", "C182", "N4")
    for key in (("B738", "N1"), ("A320", "N3"), ("C172", "N4")):
        assert h.resolve(*key) == key


def test_merge_needs_saying_so(book):
    h = Hangar(book)
    fly(book, "B738", "N1", 2)
    fly(book, "Boeing 737-800", "N1", 3)
    h.edit("B738", "N1", "B738", "N1", "Mine")
    with pytest.raises(AlreadyThere):
        h.edit("Boeing 737-800", "N1", "B738", "N1")
    assert keys(h)["Boeing 737-800", "N1"] == 3  # nothing changed
    x = h.edit("Boeing 737-800", "N1", "B738", "N1", merge=True)
    assert x["flights"] == 5 and x["name"] == "Mine"


def test_a_whole_type(book):
    h = Hangar(book)
    title = "Boeing 737-800 Passengers"
    fly(book, title, "N1")
    fly(book, title, "N2")
    h.edit(title, "N2", title, "N2", "Two")
    h.edit(title, None, "B738")
    assert keys(h) == {("B738", "N1"): 1, ("B738", "N2"): 1}
    assert {x["registration"]: x["name"] for x in h.list()} == {"N1": None, "N2": "Two"}
    assert h.resolve(title, "N3") == ("B738", "N3")  # a livery not flown yet
    h.edit("B738", "N1", "B739", "N1")
    assert h.resolve(title, "N1") == ("B739", "N1") and h.resolve(title, "N2") == ("B738", "N2")
    h.add(title, "N9")  # put in as itself: left alone
    assert h.resolve(title, "N9") == (title, "N9")


def test_the_next_flight_is_logged_as_corrected():
    tracker = FlightTracker(Logbook(":memory:"))
    fly(tracker.logbook, "B738", "N549AS")
    tracker.hangar.edit("B738", "N549AS", "B739", "N200")
    f = Flight()
    f.t.registration = "N549AS"
    run(tracker, f, 5, ground_speed_kt=15)
    [now, _] = tracker.logbook.list_flights()
    assert now["status"] == "active" and (now["aircraft"], now["registration"]) == ("B739", "N200")


CSV = """From,To,Aircraft,Registration,Off Block,On Block
KSEA,KPDX,Boeing 737-800,N549AS,2026-11-02 14:05,2026-11-02 15:01
KPDX,KSEA,Boeing 737-800,N549AS,2026-11-03 14:05,2026-11-03 15:01
KSEA,KPDX,C172,,2026-11-04 14:05,2026-11-04 15:01
KSEA,KPDX,,,2026-11-05 14:05,2026-11-05 15:01
"""


def test_import_picks_aircraft(book):
    tracker = FlightTracker(book)
    tracker.hangar.add("B738", "N549AS")
    tracker.hangar.add("SR22", "N77")
    c = TestClient(create_app(TrackerService([], tracker), book))
    p = c.post("/api/import/preview", json={"name": "a.csv", "text": CSV}).json()
    assert p["aircraft"] == [
        {"aircraft": "Boeing 737-800", "registration": "N549AS", "flights": 2, "auto": {"aircraft": "B738", "registration": "N549AS"}},
        {"aircraft": "C172", "registration": "", "flights": 1, "auto": {"aircraft": "C172", "registration": ""}},
        {"aircraft": "", "registration": "", "flights": 1, "auto": {"aircraft": "", "registration": ""}}]
    gone = [{"aircraft": "C172", "registration": "", "to": {"aircraft": "C152", "registration": ""}}]
    assert c.post("/api/import", json={"name": "a.csv", "text": CSV, "aircraft": gone}).status_code == 409
    assert book.list_flights() == []
    picks = [{"aircraft": "C172", "registration": "", "to": {"aircraft": "c72r", "registration": ""}, "auto": True},
             {"aircraft": "", "registration": "", "to": {"aircraft": "SR22", "registration": "N77"}}]
    assert c.post("/api/import", json={"name": "a.csv", "text": CSV, "aircraft": picks}).json()["added"] == 4
    assert [(f["aircraft"], f["registration"]) for f in book.list_flights()] == [
        ("SR22", "N77"), ("C72R", None), ("B738", "N549AS"), ("B738", "N549AS")]


def test_api(book):
    c = TestClient(create_app(TrackerService([], FlightTracker(book)), book))
    fly(book, "B738", "N1")
    assert c.post("/api/hangar", json={"aircraft": "A20N"}).json()["flights"] == 0
    assert c.post("/api/hangar", json={"aircraft": "A20N"}).status_code == 409
    assert c.post("/api/hangar", json={}).status_code == 400
    edit = {"from": {"aircraft": "B738", "registration": "N1"}, "to": {"aircraft": "A20N", "registration": ""}}
    assert c.put("/api/hangar", json=edit).status_code == 409
    assert c.put("/api/hangar", json={**edit, "merge": True}).json()["flights"] == 1
    assert c.put("/api/hangar", json=edit).status_code == 400  # not there any more
    assert c.delete("/api/hangar", params={"aircraft": "A20N"}).status_code == 400
    assert len(c.get("/api/hangar").json()) == 1
