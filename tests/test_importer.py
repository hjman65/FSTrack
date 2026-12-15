import json

import pytest

from fstrack import importer
from fstrack.airports import AirportDB
from fstrack.logbook import Logbook


@pytest.fixture
def airports(tmp_path):
    db = AirportDB(tmp_path / "none.csv")
    db.load_rows([
        {"ident": "KSEA", "type": "large_airport", "name": "Seattle Tacoma", "latitude_deg": "47.4502", "longitude_deg": "-122.3088"},
        {"ident": "KPDX", "type": "large_airport", "name": "Portland", "latitude_deg": "45.5887", "longitude_deg": "-122.5975"},
    ])
    return db


CSV = """Departure ICAO;Destination ICAO;Aircraft Type;Registration;Off Block;On Block;Distance (nm);Landing Rate;Simulator
KSEA;KPDX;B738;N549AS;2026-11-02 14:05;2026-11-02 15:01;121;142;MSFS 2024
KPDX;KSEA;B738;N549AS;2026-11-03T09:00:00Z;2026-11-03T09:58:00Z;;-210;X-Plane 12
;;;;;;;;
"""


def test_csv_export(airports):
    got = importer.parse(CSV, airports, source="volanta.csv")
    assert got["skipped"] == 1  # the empty row
    a, b = got["flights"]
    assert (a["dep_ident"], a["arr_ident"], a["aircraft"], a["registration"]) == ("KSEA", "KPDX", "B738", "N549AS")
    assert a["block_on"] - a["block_off"] == 56 * 60
    assert a["landing_vs_fpm"] == -142 and a["status"] == "complete" and a["landings"] == 1
    assert a["sim"] == "msfs" and b["sim"] == "xplane"
    assert a["dep_name"] == "Seattle Tacoma" and a["notes"] == "Imported from volanta.csv"
    assert b["distance_nm"] == pytest.approx(112.4, abs=0.2)  # worked out from the airports


def test_nested_json_with_date_and_duration(airports):
    data = {"flights": [{"origin": {"icao": "KSEA"}, "destination": {"icao": "KPDX"}, "date": "2026-10-01",
                         "flight_time": "1:10", "aircraft": {"icao": "A20N"}}]}
    [f] = importer.parse(json.dumps(data), airports)["flights"]
    assert (f["dep_ident"], f["arr_ident"], f["aircraft"]) == ("KSEA", "KPDX", "A20N")
    assert f["block_on"] - f["block_off"] == 70 * 60


def test_flights_already_logged_are_skipped(airports):
    book = Logbook(":memory:")
    flights = importer.parse(CSV, airports)["flights"]
    assert importer.save(flights, book) == {"added": 2, "duplicates": 0, "not_complete": 0}
    assert importer.save(importer.parse(CSV, airports)["flights"], book)["duplicates"] == 2
    assert len(book.list_flights()) == 2


def test_not_a_flight_export():
    with pytest.raises(importer.ImportFileError):
        importer.parse("name,colour\nbob,red\n")
    with pytest.raises(importer.ImportFileError):
        importer.parse("{not json")
