from dataclasses import replace

import pytest

from fstrack.airports import AirportDB
from fstrack.logbook import Logbook
from fstrack.models import Telemetry, destination
from fstrack.tracker import FlightTracker

KSEA = (47.4502, -122.3088)


@pytest.fixture
def airports(tmp_path):
    db = AirportDB(tmp_path / "none.csv")
    db.load_rows([
        {"ident": "KSEA", "type": "large_airport", "name": "Seattle Tacoma", "latitude_deg": "47.4502", "longitude_deg": "-122.3088"},
        {"ident": "KPDX", "type": "large_airport", "name": "Portland", "latitude_deg": "45.5887", "longitude_deg": "-122.5975"},
        {"ident": "WA01", "type": "heliport", "name": "Some Heliport", "latitude_deg": "47.4510", "longitude_deg": "-122.3080"},
    ])
    return db


@pytest.fixture
def tracker(airports):
    return FlightTracker(Logbook(":memory:"), airports)


class Flight:
    """Builds a plausible telemetry stream, one second per sample."""

    def __init__(self, start=KSEA):
        self.t = Telemetry(sim="demo", timestamp=1_000_000.0, lat=start[0], lon=start[1], alt_ft=400, agl_ft=0,
                           heading=180, ground_speed_kt=0, ias_kt=0, vs_fpm=0, on_ground=True,
                           engines_running=True, aircraft="B738")

    def step(self, **kw):
        t = self.t
        lat, lon = destination(t.lat, t.lon, t.heading, kw.get("ground_speed_kt", t.ground_speed_kt) / 3600)
        self.t = replace(t, timestamp=t.timestamp + 1, lat=lat, lon=lon, **kw)
        return self.t


def run(tracker, f, n, **kw):
    events = []
    for _ in range(n):
        events += tracker.update(f.step(**kw))
    return events


def full_flight(tracker, f, touchdown_vs=-150):
    ev = run(tracker, f, 3)  # parked
    ev += run(tracker, f, 30, ground_speed_kt=15)  # taxi
    ev += run(tracker, f, 20, ground_speed_kt=140, ias_kt=140)  # roll
    ev += run(tracker, f, 120, on_ground=False, ground_speed_kt=250, agl_ft=3000, alt_ft=3400, vs_fpm=1500)
    ev += run(tracker, f, 3, on_ground=False, ground_speed_kt=140, agl_ft=10, alt_ft=410, vs_fpm=touchdown_vs)
    ev += run(tracker, f, 20, on_ground=True, ground_speed_kt=60, agl_ft=0, alt_ft=400, vs_fpm=0)
    ev += run(tracker, f, 30, ground_speed_kt=12)
    ev += run(tracker, f, 10, ground_speed_kt=0, engines_running=False)
    return ev


def test_complete_flight_is_logged(tracker):
    f = Flight()
    ev = full_flight(tracker, f, touchdown_vs=-212)
    assert ev == ["block_off", "takeoff", "touchdown:-212", "landing:-212:", "block_on"]
    assert tracker.phase == "idle"
    [row] = tracker.logbook.list_flights()
    assert row["status"] == "complete"
    assert row["dep_ident"] == "KSEA"  # large airport preferred over the slightly closer heliport
    assert row["landing_vs_fpm"] == -212
    assert row["landings"] == 1
    assert row["distance_nm"] > 8
    assert row["max_alt_ft"] == 3400
    assert row["block_off"] < row["takeoff"] < row["landing"] < row["block_on"]
    detail = tracker.logbook.get_flight(row["id"])
    assert len(detail["track"]) > 20


def test_taxi_without_takeoff_is_discarded(tracker):
    f = Flight()
    assert run(tracker, f, 30, ground_speed_kt=15) == ["block_off"]
    assert tracker.end("disconnect") == ["discarded:disconnect"]
    assert tracker.logbook.list_flights() == []


def test_track_has_the_touchdown_spot(tracker):
    """The map marks the landing rate where the track was at the time of the landing."""
    full_flight(tracker, Flight())
    [row] = tracker.logbook.list_flights()
    track = tracker.logbook.get_flight(row["id"])["track"]
    [spot] = [p for p in track if p[0] == row["landing"]]
    assert spot[7] == 1  # on the ground
    assert all(not p[7] for p in track if row["takeoff"] <= p[0] < row["landing"])


def test_bounce_keeps_first_touchdown(tracker):
    f = Flight()
    run(tracker, f, 5, ground_speed_kt=15)
    run(tracker, f, 3, ground_speed_kt=140)
    run(tracker, f, 60, on_ground=False, ground_speed_kt=200, agl_ft=2000, vs_fpm=500)
    ev = run(tracker, f, 1, on_ground=False, agl_ft=5, vs_fpm=-400)
    ev += run(tracker, f, 1, on_ground=True, agl_ft=0, ground_speed_kt=130)
    ev += run(tracker, f, 2, on_ground=False, agl_ft=25, vs_fpm=-100, ground_speed_kt=125)
    ev += run(tracker, f, 1, on_ground=True, agl_ft=0, ground_speed_kt=120)
    assert ev == ["touchdown:-400", "landing:-400:", "bounce"]
    assert tracker.flight["landings"] == 1


def test_sim_touchdown_value_and_peak_g(tracker):
    """The sim's own touchdown sink rate replaces the sampled one; the G is the peak just after contact."""
    f = Flight()
    run(tracker, f, 5, ground_speed_kt=15)
    run(tracker, f, 3, ground_speed_kt=140)
    # Left over from an earlier landing: must not be taken for this one.
    run(tracker, f, 60, on_ground=False, ground_speed_kt=200, agl_ft=2000, vs_fpm=500, touchdown_vs_fpm=-90.0, g_force=1.0)
    ev = run(tracker, f, 1, on_ground=False, agl_ft=5, vs_fpm=-400, g_force=1.0)
    # The sim's value arrives a poll after the on-ground flag.
    ev += run(tracker, f, 1, on_ground=True, agl_ft=0, ground_speed_kt=130, g_force=1.18)
    ev += run(tracker, f, 1, on_ground=True, agl_ft=0, ground_speed_kt=125, touchdown_vs_fpm=-263.4, g_force=1.41)
    ev += run(tracker, f, 3, on_ground=True, agl_ft=0, ground_speed_kt=110, g_force=1.02)
    assert ev == ["touchdown:-400", "landing:-263:1.41"]
    assert tracker.flight["landing_vs_fpm"] == -263 and tracker.flight["landing_g"] == 1.41
    assert tracker.status()["landing_g"] == 1.41
    [row] = tracker.logbook.list_flights()
    assert (row["landing_vs_fpm"], row["landing_g"]) == (-263, 1.41)


def test_unchanged_sim_value_keeps_sampled_rate(tracker):
    f = Flight()
    run(tracker, f, 5, ground_speed_kt=15)
    run(tracker, f, 3, ground_speed_kt=140)
    run(tracker, f, 60, on_ground=False, ground_speed_kt=200, agl_ft=2000, vs_fpm=500, touchdown_vs_fpm=-90.0)
    run(tracker, f, 1, on_ground=False, agl_ft=5, vs_fpm=-180)
    ev = run(tracker, f, 4, on_ground=True, agl_ft=0, ground_speed_kt=120)
    assert ev == ["touchdown:-180", "landing:-180:"]


def test_touch_and_go_counts_two_landings(tracker):
    f = Flight()
    run(tracker, f, 5, ground_speed_kt=15)
    run(tracker, f, 3, ground_speed_kt=140)
    run(tracker, f, 60, on_ground=False, agl_ft=1000, vs_fpm=0)
    run(tracker, f, 1, on_ground=False, agl_ft=5, vs_fpm=-300)
    run(tracker, f, 5, on_ground=True, agl_ft=0)
    run(tracker, f, 30, on_ground=False, agl_ft=1000, vs_fpm=800)
    run(tracker, f, 1, on_ground=False, agl_ft=5, vs_fpm=-120)
    run(tracker, f, 5, on_ground=True, agl_ft=0)
    assert tracker.flight["landings"] == 2
    assert tracker.flight["landing_vs_fpm"] == -120


def test_disconnect_in_air_saves_incomplete(tracker):
    f = Flight()
    run(tracker, f, 5, ground_speed_kt=15)
    run(tracker, f, 3, ground_speed_kt=140)
    run(tracker, f, 200, on_ground=False, ground_speed_kt=250, agl_ft=5000)
    assert tracker.end("disconnect") == ["incomplete:disconnect"]
    [row] = tracker.logbook.list_flights()
    assert row["status"] == "incomplete"
    assert row["distance_nm"] > 10


def test_spawn_in_air(tracker):
    f = Flight()
    ev = run(tracker, f, 1, on_ground=False, ground_speed_kt=200, agl_ft=3000)
    assert ev == ["started_airborne"]
    assert tracker.flight["dep_ident"] is None


def test_teleport_ends_flight_and_paused_is_ignored(tracker):
    f = Flight()
    run(tracker, f, 10, ground_speed_kt=15)
    assert tracker.update(replace(f.step(), paused=True, lat=0.0)) == []
    jumped = replace(f.step(), lat=45.5887, lon=-122.5975, ground_speed_kt=0)
    assert tracker.update(jumped) == ["discarded:teleport"]
    assert tracker.phase == "idle"


def test_null_position_from_sim_menu_ignored(tracker):
    f = Flight()
    assert tracker.update(replace(f.step(), lat=0.0, lon=0.0, on_ground=False, agl_ft=5000, ground_speed_kt=300)) == []
    assert tracker.phase == "idle"


def test_back_to_back_flights(tracker):
    f = Flight()
    full_flight(tracker, f)
    f.t = replace(f.t, engines_running=True)
    full_flight(tracker, f)
    flights = tracker.logbook.list_flights()
    assert [x["status"] for x in flights] == ["complete", "complete"]


def _airborne(tracker, f):
    run(tracker, f, 3)  # parked at the gate
    run(tracker, f, 5, ground_speed_kt=15)
    run(tracker, f, 3, ground_speed_kt=140)
    run(tracker, f, 60, on_ground=False, ground_speed_kt=250, agl_ft=5000)


def test_sim_freeze_keeps_the_same_flight(tracker):
    """The sim stops answering for a while (a freeze or a long stutter): when it's back, the same
    flight carries on, so the map's line isn't cut and no second flight is logged."""
    f = Flight()
    _airborne(tracker, f)
    flight_id = tracker.flight_id
    assert tracker.suspend(f.t.timestamp) == []
    assert tracker.flight_id == flight_id
    f.t = replace(f.t, timestamp=f.t.timestamp + 20)  # 20 s frozen, flying on meanwhile
    run(tracker, f, 3)
    ev = run(tracker, f, 30)
    assert ev == []
    assert tracker.flight_id == flight_id and tracker.phase == "airborne"
    [row] = tracker.logbook.list_flights()
    assert row["status"] == "active"


def test_sim_away_too_long_ends_the_flight(tracker):
    f = Flight()
    _airborne(tracker, f)
    now = f.t.timestamp
    tracker.suspend(now)
    assert tracker.expire(now + 60) == []
    assert tracker.expire(now + 16 * 60) == ["incomplete:disconnect"]
    assert tracker.flight_id is None


def test_back_somewhere_else_after_freeze_is_a_new_flight(tracker):
    f = Flight()
    _airborne(tracker, f)
    tracker.suspend(f.t.timestamp)
    f.t = replace(f.t, lat=10.0, lon=10.0, timestamp=f.t.timestamp + 5)
    ev = run(tracker, f, 1)
    assert ev[0] == "incomplete:teleport"


def test_parked_after_landing_ends_at_once_on_disconnect(tracker):
    f = Flight()
    ev = full_flight(tracker, f)
    assert ev[-1] == "block_on"
    run(tracker, f, 2)
    assert tracker.suspend(f.t.timestamp) == []  # no flight going: nothing to keep


def test_line_starts_at_the_gate(tracker):
    f = Flight()
    run(tracker, f, 5)  # parked
    gate = (round(f.t.lat, 6), round(f.t.lon, 6))
    run(tracker, f, 10, ground_speed_kt=3)  # pushback, below block-off speed
    run(tracker, f, 30, ground_speed_kt=0)  # stopped to start engines: the pushback is kept
    run(tracker, f, 10, ground_speed_kt=15)
    track = tracker.logbook.get_flight(tracker.flight_id)["track"]
    assert (track[0][1], track[0][2]) == gate
    assert track[0][0] < tracker.flight["block_off"]
    pushback = [p for p in track if p[0] < tracker.flight["block_off"]]
    assert len(pushback) >= 3


def test_fstrack_restart_carries_on_the_flight(airports):
    """FSTrack closes (an update) while taxiing and starts again: same flight, same line."""
    book = Logbook(":memory:")
    first = FlightTracker(book, airports)
    f = Flight()
    run(first, f, 3)
    run(first, f, 20, ground_speed_kt=15)
    flight_id = first.flight_id
    assert first.shutdown() == []
    second = FlightTracker(book, airports)  # FSTrack started again
    f.t = replace(f.t, timestamp=f.t.timestamp + 40)
    assert run(second, f, 10, ground_speed_kt=15) == []
    assert second.flight_id == flight_id and second.phase == "taxi_out"
    ev = run(second, f, 20, ground_speed_kt=140, ias_kt=140) + run(second, f, 5, on_ground=False, ground_speed_kt=150, agl_ft=200)
    assert "takeoff" in ev
    [row] = book.list_flights()
    assert row["id"] == flight_id and row["dep_ident"] == "KSEA"
    track = book.get_flight(flight_id)["track"]
    assert track[0][0] < row["block_off"]  # still from the gate


def test_fstrack_restart_somewhere_else_drops_the_old_flight(airports):
    book = Logbook(":memory:")
    first = FlightTracker(book, airports)
    f = Flight()
    run(first, f, 3)
    run(first, f, 20, ground_speed_kt=15)
    first.shutdown()
    second = FlightTracker(book, airports)
    g = Flight(start=(45.5887, -122.5975))
    g.t = replace(g.t, timestamp=f.t.timestamp + 60)
    run(second, g, 3)
    assert second.flight_id is None
    assert book.list_flights() == []  # never took off: dropped, as before


def test_registration_is_logged(tracker):
    f = Flight()
    f.t = replace(f.t, registration="N549AS")
    full_flight(tracker, f)
    [row] = tracker.logbook.list_flights()
    assert row["registration"] == "N549AS"


class _Plans:
    """Stands in for PlanManager: the tracker reads the settings through it."""

    def __init__(self, settings):
        self.settings = settings

    def match_origin(self, lat, lon):
        return None


@pytest.fixture
def only_complete(airports, tmp_path):
    from fstrack.plan import Settings
    settings = Settings(tmp_path / "settings.json")
    settings.update({"logbook_keep": "complete"})
    return FlightTracker(Logbook(":memory:"), airports, _Plans(settings))


def test_only_complete_keeps_a_complete_flight(only_complete, airports):
    dry = Flight()
    full_flight(FlightTracker(Logbook(":memory:"), airports), dry)  # where the test flight lands
    airports.load_rows([
        {"ident": "KSEA", "type": "large_airport", "name": "Seattle Tacoma", "latitude_deg": "47.4502", "longitude_deg": "-122.3088"},
        {"ident": "KTIW", "type": "medium_airport", "name": "Tacoma Narrows",
                         "latitude_deg": str(dry.t.lat), "longitude_deg": str(dry.t.lon)}])
    ev = full_flight(only_complete, Flight())
    assert ev[-1] == "block_on"
    [row] = only_complete.logbook.list_flights()
    assert row["status"] == "complete" and (row["dep_ident"], row["arr_ident"]) == ("KSEA", "KTIW")


def test_only_complete_drops_a_flight_ended_in_the_air(only_complete):
    _airborne(only_complete, Flight())
    assert only_complete.end("disconnect") == ["discarded:disconnect"]
    assert only_complete.logbook.list_flights() == []


def test_only_complete_drops_a_flight_from_an_unknown_airport(only_complete):
    f = Flight()
    run(only_complete, f, 1, on_ground=False, ground_speed_kt=200, agl_ft=3000, alt_ft=3400)  # spawned in the air
    run(only_complete, f, 60, on_ground=False, ground_speed_kt=200, agl_ft=3000, alt_ft=3400)
    run(only_complete, f, 3, on_ground=False, ground_speed_kt=140, agl_ft=10, alt_ft=410, vs_fpm=-150)
    run(only_complete, f, 20, on_ground=True, ground_speed_kt=60, agl_ft=0, alt_ft=400, vs_fpm=0)
    ev = run(only_complete, f, 40, ground_speed_kt=0, engines_running=False)
    assert ev == ["discarded:unknown_airport"]
    assert only_complete.logbook.list_flights() == []


def test_only_complete_drops_a_left_over_flight(airports, tmp_path):
    from fstrack.plan import Settings
    book = Logbook(":memory:")
    first = FlightTracker(book, airports)
    _airborne(first, Flight())
    first.shutdown()  # left open, as when FSTrack updates mid-flight
    settings = Settings(tmp_path / "settings.json")
    settings.update({"logbook_keep": "complete"})
    second = FlightTracker(book, airports, _Plans(settings))
    second.expire(second.resumable[1][0] + 10 ** 6)  # never came back
    assert book.list_flights() == []


def test_save_all_is_the_default(airports, tmp_path):
    from fstrack.plan import Settings
    tracker = FlightTracker(Logbook(":memory:"), airports, _Plans(Settings(tmp_path / "s.json")))
    _airborne(tracker, Flight())
    assert tracker.end("disconnect") == ["incomplete:disconnect"]
