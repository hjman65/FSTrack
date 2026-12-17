import asyncio

from fastapi.testclient import TestClient

from fstrack.logbook import Logbook
from fstrack.server import create_app
from fstrack.service import TrackerService
from fstrack.sources import DemoSource
from fstrack.tracker import FlightTracker


def make_client():
    logbook = Logbook(":memory:")
    fid = logbook.create_flight(status="complete", sim="xplane", aircraft="C172", dep_ident="KSEA", arr_ident="KPDX",
                                block_off=100.0, block_on=3700.0, distance_nm=120.5)
    logbook.add_points(fid, [(100.0, 47.4, -122.3, 400, 0, 0, 180, 1), (200.0, 47.0, -122.4, 5000, 200, 500, 180, 0)])
    service = TrackerService([DemoSource()], FlightTracker(logbook))
    return TestClient(create_app(service, logbook)), fid


def test_api_and_live_socket():
    client, fid = make_client()
    with client:
        assert "FSTrack" in client.get("/").text
        assert client.get("/static/js/start.js").status_code == 200

        # The demo source may already have started a live flight: only check the saved one.
        flights = client.get("/api/flights").json()
        assert [f["id"] for f in flights if f["status"] != "active"] == [fid]
        detail = client.get(f"/api/flights/{fid}").json()
        assert len(detail["track"]) == 2
        geo = client.get(f"/api/flights/{fid}/geojson")
        assert geo.json()["geometry"]["coordinates"][1] == [-122.4, 47.0, 1524.0]

        with client.websocket_connect("/ws/live") as ws:
            snap = ws.receive_json()
            for _ in range(20):
                if snap["connected"] and snap["telemetry"]:
                    break
                snap = ws.receive_json()
            assert snap["sim"] == "Demo flight"
            assert snap["telemetry"]["aircraft"] == "B738"

        assert client.delete(f"/api/flights/{fid}").status_code == 200
        assert client.get(f"/api/flights/{fid}").status_code == 404
        assert client.delete(f"/api/flights/{fid}").status_code == 404


def test_traffic_is_nearest_first_within_range_and_never_fatal():
    from fstrack.models import Telemetry, TrafficAircraft, destination
    from fstrack.sources.base import SimSource

    me = Telemetry(sim="demo", timestamp=0, lat=47.0, lon=-122.0, alt_ft=5000, agl_ft=4000, heading=0,
                   ground_speed_kt=200, ias_kt=180, vs_fpm=0)

    def ac(name, nm):
        lat, lon = destination(me.lat, me.lon, 90, nm)
        return TrafficAircraft(id=name, lat=lat, lon=lon, alt_ft=3000, heading=0, callsign=name)

    class Src(SimSource):
        fail = False
        def connect(self): return True
        def read(self): return None
        def close(self): pass
        def traffic(self):
            if self.fail:
                raise RuntimeError("boom")
            return [ac("far", 150), ac("mid", 40), ac("near", 2)]

    src = Src()
    service = TrackerService([src], FlightTracker(Logbook(":memory:")))
    service.latest = me
    service._update_traffic(src)
    assert [a["callsign"] for a in service.snapshot()["traffic"]] == ["near", "mid"]
    src.fail = True
    service._update_traffic(src)  # logged, not raised
    assert service.snapshot()["traffic"] == []


def test_demo_sim_reports_traffic():
    src = DemoSource()
    assert src.traffic() is None  # not connected
    src.connect()
    found = src.traffic()
    assert len(found) == 3 and {a.type for a in found} == {"A321", "C172", "B39M"}
    assert all(0 <= a.heading < 360 for a in found)


def test_remove_flights_that_are_not_complete():
    client, fid = make_client()
    with client:
        # Only a complete flight is logged (and maybe the demo's live one, which never counts).
        assert client.get("/api/flights/not-complete").json() == {"count": 0}
        assert client.delete("/api/flights/not-complete").json() == {"deleted": 0}
        assert client.get(f"/api/flights/{fid}").status_code == 200


def test_live_feed_ends_with_the_page_when_nothing_changes():
    """With no sim there's nothing new to send, which is when a page that's gone is easy to miss."""
    logbook = Logbook(":memory:")
    app = create_app(TrackerService([], FlightTracker(logbook)), logbook)
    said = [{"type": "websocket.connect"}, {"type": "websocket.disconnect", "code": 1001}]
    sent = []

    async def receive():
        return said.pop(0)

    async def send(message):
        sent.append(message["type"])

    scope = {"type": "websocket", "path": "/ws/live", "raw_path": b"/ws/live", "query_string": b"", "headers": [],
             "scheme": "ws", "root_path": "", "subprotocols": []}
    asyncio.run(asyncio.wait_for(app(scope, receive, send), timeout=5))
    assert sent[0] == "websocket.accept"
