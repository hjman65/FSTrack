"""HTTP + WebSocket API and the static web UI."""

from __future__ import annotations

import asyncio
import json
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI, HTTPException, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse, Response
from fastapi.staticfiles import StaticFiles

from .logbook import Logbook
from .service import TrackerService

STATIC = Path(__file__).parent / "static"
LIVE_INTERVAL_S = 0.25


def create_app(service: TrackerService, logbook: Logbook) -> FastAPI:
    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        service.start()
        yield
        await asyncio.to_thread(service.stop)

    app = FastAPI(title="FSTrack", lifespan=lifespan)

    @app.get("/")
    def index() -> FileResponse:
        return FileResponse(STATIC / "index.html")

    @app.get("/api/status")
    def status() -> dict:
        return service.snapshot()

    @app.get("/api/flights")
    def flights() -> list[dict]:
        return logbook.list_flights()

    @app.get("/api/flights/{flight_id}")
    def flight(flight_id: int) -> dict:
        f = logbook.get_flight(flight_id)
        if f is None:
            raise HTTPException(404, "flight not found")
        return f

    @app.get("/api/flights/{flight_id}/geojson")
    def flight_geojson(flight_id: int) -> Response:
        data = logbook.export_geojson(flight_id)
        if data is None:
            raise HTTPException(404, "flight not found")
        return Response(
            data,
            media_type="application/geo+json",
            headers={"Content-Disposition": f'attachment; filename="fstrack-flight-{flight_id}.geojson"'},
        )

    @app.delete("/api/flights/{flight_id}")
    def delete_flight(flight_id: int) -> dict:
        if service.tracker.flight_id == flight_id:
            raise HTTPException(409, "cannot delete the flight in progress")
        if not logbook.delete_flight(flight_id):
            raise HTTPException(404, "flight not found")
        return {"deleted": flight_id}

    @app.websocket("/ws/live")
    async def live(ws: WebSocket) -> None:
        await ws.accept()
        last = None
        try:
            while True:
                snap = json.dumps(service.snapshot())
                if snap != last:
                    await ws.send_text(snap)
                    last = snap
                await asyncio.sleep(LIVE_INTERVAL_S)
        except (WebSocketDisconnect, RuntimeError):
            pass

    app.mount("/static", StaticFiles(directory=STATIC), name="static")
    return app
