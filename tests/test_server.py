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
        assert client.get("/static/app.js").status_code == 200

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
