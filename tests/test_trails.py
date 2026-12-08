"""Trails: the line drawn behind another aircraft you click on the map."""

from fastapi.testclient import TestClient

from fstrack.logbook import Logbook
from fstrack.models import destination
from fstrack.server import create_app
from fstrack.service import TrackerService
from fstrack.tracker import FlightTracker
from fstrack.trails import Trails
from fstrack.vatsim import Vatsim
from tests.test_vatsim import Feed


def test_points_are_spaced_and_aircraft_kept_apart():
    t = Trails(min_nm=1.0, clock=lambda: 0)
    for nm in (0, 0.5, 1.2, 2.5):
        t.update([("a", *destination(47, -122, 90, nm), nm, False, 90, 250, 9000), ("b", 10.0, 20.0, 5.0, True, 0, 0, 433)])
    assert [p[2] for p in t.get("a")] == [0, 1.2, 2.5]  # the 0.5 nm step was too small to keep
    assert t.get("b") == [[10.0, 20.0, 5.0, 1, 0, 0, 433]]
    assert t.get("nobody") == []


def test_long_trails_are_thinned_not_cut():
    t = Trails(min_nm=1.0, max_points=10, clock=lambda: 0)
    for nm in range(0, 30, 2):
        t.update([("a", *destination(47, -122, 90, nm), nm, False, 90, 250, 9000)])
    pts = t.get("a")
    assert len(pts) <= 10
    assert pts[0] == [47.0, -122.0, 0, 0, 90, 250, 9000]  # still starts where it was first seen...
    assert pts[-1] == [*(round(x, 5) for x in destination(47, -122, 90, 28)), 28, 0, 90, 250, 9000]  # ...and ends where it is


def test_full_trails_keep_their_corners():
    # East for 6 nm, then a sharp turn north for 6 nm, a point every 0.1 nm: an L, like a taxi turn.
    t = Trails(min_nm=0.01, max_points=60, clock=lambda: 0)
    corner = destination(47, -122, 90, 6)
    for i in range(61):
        t.update([("a", *destination(47, -122, 90, i / 10), i, True, 90, 15, 433)])
    for i in range(1, 61):
        t.update([("a", *destination(*corner, 0, i / 10), 60 + i, True, 0, 15, 433)])
    pts = t.get("a")
    assert len(pts) <= 60
    assert any(p[2] == 60 for p in pts)  # the corner survived; the straight legs gave up points


def test_teleports_restart_and_unseen_aircraft_are_forgotten():
    now = [0.0]
    t = Trails(min_nm=1.0, forget_s=60, clock=lambda: now[0])
    t.update([("a", 47.0, -122.0, 0, False, 0, 0, 0), ("b", 47.0, -122.0, 0, False, 0, 0, 0)])
    now[0] = 30
    t.update([("a", 50.0, -122.0, 30, False, 0, 0, 0)])  # 180 nm in one update
    assert t.get("a") == [[50.0, -122.0, 30, 0, 0, 0, 0]]
    now[0] = 70
    t.update([("a", 50.0, -122.0, 70, False, 0, 0, 0)])
    assert t.get("b") == []  # not seen for 70 s
    now[0] = 200
    t.update([])  # updates stopped for longer than forget_s: everything is stale
    assert t.get("a") == []


def test_api_serves_sim_and_vatsim_trails():
    service = TrackerService([], FlightTracker(Logbook(":memory:")))
    service.trails.update([("msfs-7", 47.0, -122.0, 100.0, True, 182.4, 12.6, 433.4)])
    vatsim = Vatsim(Feed())
    vatsim.pilots_in(-90, -180, 90, 180)  # one feed fetch records every pilot
    client = TestClient(create_app(service, Logbook(":memory:"), vatsim=vatsim))
    assert client.get("/api/trail/msfs-7").json() == {"points": [[47.0, -122.0, 100.0, 1, 182, 13, 433]]}
    assert client.get("/api/trail/vatsim-ASA1").json() == {"points": [[47.4, -122.3, 1796680750.0, 0, 10, 250, 35000]]}  # when reported
    assert client.get("/api/trail/msfs-99").json() == {"points": []}


def test_vatsim_records_in_the_background_only_when_on_and_nobody_else_fetched():
    from fstrack.vatsim import BACKGROUND_REFRESH_S

    now = [1000.0]
    feed = Feed()
    v = Vatsim(feed, clock=lambda: now[0])
    on = [True]
    assert v.background_tick(lambda: on[0])  # first fetch
    assert v.trails.get("vatsim-ASA1") == [[47.4, -122.3, 1796680750.0, 0, 10, 250, 35000]]
    fetches = lambda: sum("status" not in url for url in feed.calls)  # noqa: E731
    assert fetches() == 1
    now[0] += 20
    v.pilots_in(-90, -180, 90, 180)  # a map showing VATSIM fetched just now
    now[0] += BACKGROUND_REFRESH_S - 1
    assert not v.background_tick(lambda: on[0])  # too soon after the map's fetch
    now[0] += 1
    on[0] = False
    assert not v.background_tick(lambda: on[0])  # switched off in Settings
    assert fetches() == 2
    on[0] = True
    assert v.background_tick(lambda: on[0])
    assert fetches() == 3


def test_background_recording_setting(tmp_path):
    from fstrack.plan import Settings

    s = Settings(tmp_path / "s.json")
    assert s.get()["vatsim_record"] is True
    assert s.update({"vatsim_record": 0})["vatsim_record"] is False
    assert Settings(tmp_path / "s.json").get()["vatsim_record"] is False


def test_vatsim_trail_goes_back_to_takeoff_with_the_recorder():
    asked = []

    def history(callsign):
        asked.append(callsign)
        # A point a minute from takeoff, ending 30 s before FSTrack's own trail starts.
        return [[47.0 + i / 100, -122.3, 1796680750.0 - 30 - 60 * (5 - i), 0, 0, 250, 30000] for i in range(5)]

    now = [1000.0]
    v = Vatsim(Feed(), clock=lambda: now[0], get_history=history)
    v.pilots_in(-90, -180, 90, 180)  # FSTrack's own trail: one point, at 47.4, -122.3
    full = v.full_trail("vatsim-ASA1")
    assert [p[0] for p in full] == [47.0, 47.01, 47.02, 47.03, 47.04, 47.4]
    v.full_trail("vatsim-ASA1")
    assert asked == ["ASA1"]  # cached for a minute


def test_recorder_history_from_another_flight_or_unavailable_is_left_out():
    from fstrack.vatsim import VatsimError

    def other_flight(callsign):  # same callsign, but yesterday's flight on the other side of the world
        return [[-33.9, 151.2, 1796600000.0, 0, 0, 450, 38000]]

    def down(callsign):
        raise VatsimError("offline")

    for history in (other_flight, down):
        v = Vatsim(Feed(), clock=lambda: 1000.0, get_history=history)
        v.pilots_in(-90, -180, 90, 180)
        assert v.full_trail("vatsim-ASA1") == v.trails.get("vatsim-ASA1")
