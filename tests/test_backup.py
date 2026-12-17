import sqlite3

import pytest
from fastapi.testclient import TestClient

from fstrack import backup
from fstrack.hangar import Hangar
from fstrack.logbook import Logbook
from fstrack.server import create_app
from fstrack.service import TrackerService
from fstrack.tracker import FlightTracker

TYPE = {"Content-Type": "application/vnd.sqlite3"}


def logbook(path, *routes):
    lb = Logbook(path)
    hangar = Hangar(lb)
    for i, (dep, arr) in enumerate(routes):
        fid = lb.create_flight(status="complete", sim="msfs", aircraft="B738", dep_ident=dep, arr_ident=arr,
                               block_off=1000.0 + i, takeoff=1100.0 + i, landing_vs_fpm=-120, plan_id="P1")
        lb.add_points(fid, [(1100.0 + i, 47.4, -122.3, 400, 140, 0, 180, 0), (1200.0 + i, 46, -122, 9000, 300, 0, 180, 0)])
    lb.save_plan({"ofp_id": "P1", "fixes": []}, "<pre>OFP</pre>")
    return lb, hangar


@pytest.fixture
def mine(tmp_path):
    lb, hangar = logbook(tmp_path / "data" / "logbook.db", ("KSEA", "KPDX"), ("KPDX", "KSFO"))
    hangar.add("B772", "N7TEST", "Big one")
    return lb


def routes(lb):
    return sorted((f["dep_ident"], f["arr_ident"]) for f in lb.list_flights())


def test_everything_comes_back(tmp_path, mine):
    file = tmp_path / "backup.db"
    backup.save_copy(mine, file)
    assert backup.look_at(file) == {"flights": 2, "first": 1000.0, "last": 1001.0}

    other, hangar = logbook(tmp_path / "new" / "logbook.db", ("EGLL", "LFPG"))
    out = backup.restore(other, file, tmp_path / "new" / "backups")
    assert out["flights"] == 2 and routes(other) == routes(mine)
    for a, b in zip(mine.list_flights(), other.list_flights()):
        assert mine.get_flight(a["id"]) == other.get_flight(b["id"])
    assert other.get_plan("P1")[1] == "<pre>OFP</pre>"
    assert any(a["registration"] == "N7TEST" and a["name"] == "Big one" for a in hangar.list())
    # The logbook as it was is kept, and can itself be restored.
    copy = tmp_path / "new" / "backups" / out["copy"]
    backup.restore(other, copy, None)
    assert routes(other) == [("EGLL", "LFPG")]
    # New flights go on as usual.
    assert other.create_flight(status="complete", sim="msfs") > 1


def test_backup_from_an_older_fstrack(tmp_path, mine):
    file = tmp_path / "old.db"
    db = sqlite3.connect(file)
    db.executescript("""
        CREATE TABLE flights (id INTEGER PRIMARY KEY, status TEXT, sim TEXT, aircraft TEXT, dep_ident TEXT, arr_ident TEXT,
                              block_off REAL, takeoff REAL);
        CREATE TABLE track (flight_id INTEGER, t REAL, lat REAL, lon REAL);
        INSERT INTO flights VALUES (7, 'complete', 'xplane', 'C172', 'KBFI', 'KPAE', 5, 6);
        INSERT INTO track VALUES (7, 6, 47.5, -122.3), (99, 6, 1, 1);""")
    db.close()
    backup.restore(mine, file, None)
    f = mine.get_flight(7)
    assert f["dep_ident"] == "KBFI" and f["landing_g"] is None and len(f["track"]) == 1


def test_only_values_of_the_right_kind(tmp_path, mine):
    file = tmp_path / "odd.db"
    backup.save_copy(mine, file)
    db = sqlite3.connect(file)
    db.execute("UPDATE flights SET landing_vs_fpm = '<img src=x>', aircraft = x'00ff'")
    db.execute("INSERT INTO plans VALUES ('BAD', 1, 'not json', NULL)")
    db.commit()
    db.close()
    backup.restore(mine, file, None)
    assert all(f["landing_vs_fpm"] is None and f["aircraft"] is None for f in mine.list_flights())
    assert mine.get_plan("BAD") == (None, None)


def test_a_flight_going_on(tmp_path, mine):
    mine.create_flight(status="active", sim="msfs", block_off=2000.0, takeoff=2100.0)
    mine.create_flight(status="active", sim="msfs", block_off=3000.0)  # never took off
    file = tmp_path / "backup.db"
    backup.save_copy(mine, file)
    with pytest.raises(backup.BackupError, match="in progress"):
        backup.restore(mine, file, None)
    # Put back somewhere else, it has ended.
    other, _ = logbook(tmp_path / "new.db")
    backup.restore(other, file, None)
    assert other.unfinished() == []
    assert [f["status"] for f in other.list_flights()] == ["incomplete", "complete", "complete"]


def test_files_that_arent_backups(tmp_path, mine):
    before = routes(mine)
    text = tmp_path / "a.db"
    text.write_text("not a database at all")
    empty = tmp_path / "b.db"
    sqlite3.connect(empty).executescript("CREATE TABLE notes (a)")
    view = tmp_path / "c.db"
    sqlite3.connect(view).executescript("CREATE TABLE track (flight_id); CREATE VIEW flights AS SELECT 1 AS id")
    damaged = tmp_path / "d.db"
    backup.save_copy(mine, damaged)
    data = bytearray(damaged.read_bytes())
    data[4096:12288] = b"\xff" * 8192
    damaged.write_bytes(data)
    for file in (text, empty, view, damaged):
        with pytest.raises(backup.BackupError):
            backup.restore(mine, file, None)
    assert routes(mine) == before


def test_nothing_changes_when_it_fails_halfway(tmp_path, mine):
    file = tmp_path / "half.db"
    backup.save_copy(mine, file)
    db = sqlite3.connect(file)
    db.executescript("UPDATE flights SET arr_ident = 'XXXX'; UPDATE track SET lat = 'north'")  # a track needs positions
    db.close()
    before = routes(mine)
    with pytest.raises(backup.BackupError, match="hasn't changed"):
        backup.restore(mine, file, None)
    assert routes(mine) == before and len(mine.get_flight(1)["track"]) == 2
    mine.create_flight(status="complete", sim="msfs")  # still works


def test_only_the_last_copies_are_kept(tmp_path, mine):
    copies = tmp_path / "backups"
    copies.mkdir()
    for i in range(9):
        (copies / f"logbook before restore 2020-01-0{i + 1} 000000.db").write_text("")
    (copies / "mine.db").write_text("")
    file = tmp_path / "backup.db"
    backup.save_copy(mine, file)
    backup.restore(mine, file, copies)
    assert len(list(copies.glob("logbook before restore *.db"))) == backup.KEEP_COPIES and (copies / "mine.db").exists()


def test_no_copy_no_restore(tmp_path, mine):
    file = tmp_path / "backup.db"
    backup.save_copy(mine, file)
    (tmp_path / "taken").write_text("a file, so no folder can be made here")
    with pytest.raises(backup.BackupError, match="Nothing was changed"):
        backup.restore(mine, file, tmp_path / "taken" / "backups")
    assert len(mine.list_flights()) == 2


def test_a_flight_to_carry_on_is_let_go(tmp_path, mine):
    """Its number means another flight once the logbook is replaced."""
    file = tmp_path / "backup.db"
    backup.save_copy(mine, file)
    fid = mine.create_flight(status="active", sim="msfs", block_off=2000.0, takeoff=2100.0, distance_nm=50.0)
    mine.add_points(fid, [(2200.0, 46, -122, 9000, 300, 0, 180, 0)])
    tracker = FlightTracker(mine)
    assert tracker.resumable
    client = TestClient(create_app(TrackerService([], tracker), mine))
    assert client.post("/api/logbook/restore", content=b"junk", headers=TYPE).status_code == 422
    assert tracker.resumable  # a wrong file changes nothing
    assert client.post("/api/logbook/restore", content=file.read_bytes(), headers=TYPE).status_code == 200
    assert tracker.resumable is None and len(mine.list_flights()) == 2


def test_over_http(mine):
    tracker = FlightTracker(mine)
    client = TestClient(create_app(TrackerService([], tracker), mine))
    r = client.get("/api/logbook/backup")
    assert r.status_code == 200 and "FSTrack logbook" in r.headers["content-disposition"].replace("%20", " ")
    file = r.content
    mine.delete_flight(1)
    look = client.post("/api/logbook/restore?check=1", content=file, headers=TYPE).json()
    assert look["flights"] == 2 and look["now"] == 1 and len(mine.list_flights()) == 1  # only looked
    assert client.post("/api/logbook/restore", content=file).status_code == 415  # as another website could send
    assert client.post("/api/logbook/restore", content=b"junk", headers=TYPE).status_code == 422
    tracker.flight_id = 2
    assert client.post("/api/logbook/restore", content=file, headers=TYPE).status_code == 409
    tracker.flight_id = None
    assert client.post("/api/logbook/restore", content=file, headers=TYPE).json()["flights"] == 2
    assert len(mine.list_flights()) == 2
    assert len(list((mine.path.parent / "backups").glob("*.db"))) == 1
