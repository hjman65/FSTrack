"""HTTP + WebSocket API and the static web UI."""

from __future__ import annotations

import asyncio
import json
import shutil
import tempfile
import time
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI, HTTPException, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse, HTMLResponse, Response
from fastapi.staticfiles import StaticFiles
from starlette.background import BackgroundTask

from . import __version__, simbrief
from .airports import AirportDB
from .diagrams import DiagramError, DiagramStore
from .hangar import AlreadyThere, HangarError
from .discord import DiscordPresence
from .logbook import Logbook
from .acars import Datalink
from .phone import TOKEN_COOKIE, PairError, PhoneServer, flight_brief
from .plan import PlanManager, Settings, public_settings
from .service import TrackerService
from .taxi import TaxiRoutes
from .updater import Updater
from . import backup, importer
from .navdata import NavData, pilot_route
from .sayintentions import SayIntentions
from .vatsim import Vatsim, VatsimError
from .vatsim_atc import AirspaceData, VatsimATC
from .weather import Weather, WeatherError

STATIC = Path(__file__).parent / "static"
LIVE_INTERVAL_S = 0.25
BACKUP_TYPE = "application/vnd.sqlite3"
MAX_BACKUP_BYTES = 4_000_000_000


class PageFiles(StaticFiles):
    """The page's files, checked for a newer version on every load (unchanged ones aren't sent
    again), so a browser never runs the page from before an update."""

    def file_response(self, *args, **kwargs) -> Response:
        r = super().file_response(*args, **kwargs)
        r.headers["Cache-Control"] = "no-cache"
        return r


# The OFP comes from SimBrief: show it, but never let it run scripts or load anything.
OFP_CSP = "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:"


def _ofp_page(html: str | None) -> HTMLResponse:
    if not html:
        raise HTTPException(404, "no OFP text for this plan")
    page = ("<!DOCTYPE html><html><head><meta charset='utf-8'><style>body{background:#fff;color:#000;"
            "font:13px/1.25 'Courier New',monospace;margin:16px}pre{white-space:pre-wrap}</style></head>"
            f"<body>{html}</body></html>")
    return HTMLResponse(page, headers={"Content-Security-Policy": OFP_CSP})


def create_app(service: TrackerService, logbook: Logbook, updater: Updater | None = None,
               plans: PlanManager | None = None, settings: Settings | None = None,
               airports: AirportDB | None = None, weather: Weather | None = None,
               diagrams: DiagramStore | None = None, vatsim: Vatsim | None = None,
               vatsim_atc: VatsimATC | None = None, phone: PhoneServer | None = None,
               navdata: NavData | None = None, sayintentions: SayIntentions | None = None,
               discord: DiscordPresence | None = None, datalink: Datalink | None = None) -> FastAPI:
    updater = updater or Updater()
    weather = weather or Weather()
    vatsim = vatsim or Vatsim()
    vatsim_atc = vatsim_atc or VatsimATC(vatsim, AirspaceData(None))  # no data dir: kept in memory only
    navdata = navdata or NavData(airports.dir if airports is not None else None)
    def _si_position():
        t = service.latest
        return (t.lat, t.lon, t.alt_ft) if t is not None else None

    def _si_airport(code: str):
        a = airports.get(code) if airports is not None else None
        return (a.lat, a.lon) if a else None

    sayintentions = sayintentions or SayIntentions(
        dev_key=lambda: settings.get().get("sayintentions_dev_key", "") if settings is not None else "",
        position=_si_position, airport=_si_airport)
    datalink = datalink or Datalink(logon=sayintentions.account_key)
    # Trails on the ground follow the taxiways (needs airport diagrams).
    taxi = TaxiRoutes(airports, diagrams) if airports is not None and diagrams is not None else None

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        service.start()
        if discord is not None:
            discord.start()
        yield
        if discord is not None:
            await asyncio.to_thread(discord.stop)
        updater.stop()
        datalink.stop()
        vatsim.stop()
        await asyncio.to_thread(service.stop)

    def snapshot() -> dict:
        return {**service.snapshot(), "version": __version__, "update": updater.state()}

    app = FastAPI(title="FSTrack", lifespan=lifespan)

    @app.get("/")
    def index() -> FileResponse:
        return FileResponse(STATIC / "index.html", headers={"Cache-Control": "no-cache"})

    @app.get("/api/status")
    def status() -> dict:
        return snapshot()

    @app.get("/api/update")
    def update_state() -> dict:
        return updater.state()

    @app.post("/api/update/check")
    async def update_check() -> dict:
        return await asyncio.to_thread(updater.check)

    @app.post("/api/update/install")
    def update_install() -> dict:
        try:
            updater.start_install()
        except RuntimeError as exc:
            raise HTTPException(409, str(exc)) from exc
        return updater.state()

    # ----------------------------------------------------------- phone app
    def _phone(request: Request | None = None) -> PhoneServer:
        if phone is None:
            raise HTTPException(404, "phone app unavailable")
        # Pairing admin belongs to whoever sits at this PC: never to the network (the phone
        # listener refuses these paths too, this covers FSTrack started with --host).
        if request is not None and (request.client is None or request.client.host not in ("127.0.0.1", "::1")):
            raise HTTPException(403, "only from this PC")
        return phone

    @app.get("/api/phone")
    def phone_state(request: Request) -> dict:
        ph = _phone(request)
        st = ph.state()
        if st["enabled"]:
            st["code"], st["code_expires_in"] = ph.access.code()
        return st

    @app.put("/api/phone")
    async def phone_set(request: Request, body: dict) -> dict:
        ph = _phone(request)
        await asyncio.to_thread(ph.set_enabled, bool(body.get("enabled")))
        return phone_state(request)

    @app.post("/api/phone/code")
    def phone_new_code(request: Request) -> dict:
        _phone(request).access.new_code()
        return phone_state(request)

    @app.delete("/api/phone/devices/{device_id}")
    def phone_remove(request: Request, device_id: str) -> dict:
        if not _phone(request).access.remove(device_id):
            raise HTTPException(404, "no such phone")
        return phone_state(request)

    @app.post("/api/phone/pair")
    def phone_pair(body: dict) -> dict:
        try:
            return _phone().access.pair(str(body.get("code", "")), str(body.get("device", "")))
        except PairError as exc:
            raise HTTPException(403, str(exc)) from exc

    @app.get("/api/phone/hello")
    def phone_hello(request: Request) -> dict:
        ph = _phone()
        token = request.headers.get("x-fstrack-token") or request.cookies.get(TOKEN_COOKIE)
        return {"app": "fstrack", "id": ph.access.server_id, "name": ph.access.name, "version": __version__,
                "paired": ph.access.check(token) is not None}

    @app.get("/api/brief")
    def flight_brief_for_phone() -> dict:
        """For the app's notifications (takeoff, landing, top of descent, time left)."""
        return flight_brief(snapshot(), time.time(), datalink.state())

    # ------------------------------------------------------------ settings
    @app.get("/api/sayintentions")
    async def sayintentions_status(brief: bool = False) -> dict:
        return await asyncio.to_thread(sayintentions.running if brief else sayintentions.status)

    @app.get("/api/sayintentions/airport/{code}")
    async def sayintentions_airport(code: str) -> dict:
        try:
            return await asyncio.to_thread(sayintentions.airport, code)
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from exc

    # Datalink with SayIntentions ATC (a PDC, telexes, CPDLC answers): see acars.py.
    def dl_suggest() -> dict:
        """What SayIntentions and the SimBrief plan know for the forms: callsign, type, airports..."""
        suggest = sayintentions.pdc_defaults()
        plan = _plans().summary() if plans is not None else None
        if plan:
            suggest = {"type": plan.get("aircraft_icao") or "", **suggest}
            for k, v in (("callsign", plan.get("callsign")), ("origin", plan.get("origin")), ("dest", plan.get("destination"))):
                suggest[k] = suggest.get(k) or v or ""
        return suggest

    @app.get("/api/acars")
    async def acars_state() -> dict:
        return {**datalink.state(), "suggest": await asyncio.to_thread(dl_suggest)}

    @app.post("/api/acars/pdc")
    async def acars_pdc(body: dict) -> dict:
        try:
            return await asyncio.to_thread(datalink.request_pdc, body.get("callsign"), body.get("type"), body.get("origin"),
                                           body.get("dest"), body.get("stand", ""), body.get("atis", ""))
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from exc

    @app.post("/api/acars/telex")
    async def acars_telex(body: dict) -> dict:
        def send() -> dict:
            callsign = body.get("callsign") or datalink.state()["callsign"] or dl_suggest().get("callsign")
            return datalink.send_telex(callsign, body.get("to"), body.get("text"))
        try:
            return await asyncio.to_thread(send)
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from exc

    @app.post("/api/acars/reply")
    async def acars_reply(body: dict) -> dict:
        try:
            return await asyncio.to_thread(datalink.reply, int(body.get("id", 0)), body.get("answer", ""))
        except KeyError as exc:
            raise HTTPException(404, "No such message") from exc
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from exc

    @app.post("/api/sayintentions/wilco")
    async def sayintentions_wilco() -> dict:
        try:
            return await asyncio.to_thread(sayintentions.accept_handoff)
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from exc
        except Exception as exc:  # noqa: BLE001
            raise HTTPException(502, "SayIntentions didn't answer") from exc

    @app.get("/api/settings")
    def get_settings() -> dict:
        if settings is None:
            raise HTTPException(404, "settings unavailable")
        return public_settings(settings.get())

    @app.put("/api/settings")
    def put_settings(body: dict) -> dict:
        if settings is None:
            raise HTTPException(404, "settings unavailable")
        saved = settings.update(body)
        if discord is not None:
            discord.wake()
        return public_settings(saved)

    @app.get("/api/discord")
    def discord_state() -> dict:
        if discord is None:
            raise HTTPException(404, "Discord presence unavailable")
        return discord.state()

    # ----------------------------------------------------------- SimBrief
    def _plans() -> PlanManager:
        if plans is None:
            raise HTTPException(404, "flight plans unavailable")
        return plans

    @app.post("/api/simbrief/import")
    async def simbrief_import() -> dict:
        try:
            return await asyncio.to_thread(_plans().import_latest)
        except simbrief.SimBriefError as exc:
            raise HTTPException(400, str(exc)) from exc

    @app.get("/api/plan")
    def get_plan() -> dict:
        plan, html = _plans().get()
        if plan is None:
            raise HTTPException(404, "no flight plan loaded")
        return {**plan, "has_ofp": bool(html)}

    @app.delete("/api/plan")
    def clear_plan() -> dict:
        _plans().clear()
        return {"cleared": True}

    @app.get("/api/plan/ofp")
    def plan_ofp() -> HTMLResponse:
        return _ofp_page(_plans().get()[1])

    @app.get("/api/plans/{ofp_id}/ofp")
    def saved_ofp(ofp_id: str) -> HTMLResponse:
        return _ofp_page(logbook.get_plan(ofp_id)[1])

    @app.get("/api/simbrief/dispatch")
    def simbrief_dispatch() -> dict:
        """Pre-filled SimBrief planner link: from where the aircraft is now."""
        snap = service.snapshot()
        t = snap["telemetry"]
        origin = None
        if t and airports:
            a = airports.nearest(t["lat"], t["lon"])
            origin = a.ident if a else None
        aircraft = (t or {}).get("aircraft") or None
        if aircraft and not (2 <= len(aircraft) <= 4 and aircraft.isalnum()):
            aircraft = None  # an MSFS title such as "Cessna 172 Skyhawk" isn't an ICAO type code
        return {"url": simbrief.dispatch_url(origin, aircraft)}

    # ------------------------------------------------------------ airports
    @app.get("/api/airports/{code}")
    def airport(code: str) -> dict:
        a = airports.get(code) if airports else None
        if a is None:
            raise HTTPException(404, "airport not found")
        return a.to_dict(full=True)

    @app.get("/api/airport-codes")
    def airport_codes() -> list[list]:
        return airports.icao_codes() if airports else []

    @app.get("/api/runways")
    def runways(south: float, west: float, north: float, east: float) -> list[dict]:
        if not airports:
            return []
        return [r.to_dict() for r in airports.runways_in(south, west, north, east)]

    # ------------------------------------------------------------- weather
    async def _wx(fn, *args):
        try:
            return await asyncio.to_thread(fn, *args)
        except WeatherError as exc:
            raise HTTPException(503, str(exc)) from exc

    @app.get("/api/wx/radar")
    async def wx_radar(have: str = "") -> dict:
        return await _wx(weather.radar, have)

    @app.get("/api/wx/metars")
    async def wx_metars(south: float, west: float, north: float, east: float) -> list[dict]:
        return await _wx(weather.metars, south, west, north, east)

    @app.get("/api/wx/sigmets")
    async def wx_sigmets() -> dict:
        return await _wx(weather.sigmets)

    # -------------------------------------------------------------- VATSIM
    @app.get("/api/vatsim")
    async def vatsim_pilots(south: float, west: float, north: float, east: float, since: str | None = None) -> dict:
        navdata.load_async()  # ready for when one is clicked
        try:
            return await asyncio.to_thread(vatsim.pilots_in, south, west, north, east, since)
        except VatsimError as exc:
            raise HTTPException(503, str(exc)) from exc

    @app.get("/api/trail/{aircraft_id}")
    async def trail(aircraft_id: str) -> dict:
        """Where another aircraft has been: sim traffic since FSTrack saw it; VATSIM pilots from
        takeoff, with FSTrack's recorder."""
        def get() -> list:
            pts = vatsim.full_trail(aircraft_id) if aircraft_id.startswith("vatsim-") else service.trails.get(aircraft_id)
            return taxi.apply(pts) if taxi else pts
        return {"points": await asyncio.to_thread(get)}

    @app.get("/api/vatsim/route/{callsign}")
    async def vatsim_route(callsign: str) -> dict:
        """A pilot's filed route as points on the map, from their departure to their arrival."""
        try:
            out = await asyncio.to_thread(pilot_route, callsign, vatsim, airports, navdata)
        except VatsimError as exc:
            raise HTTPException(503, str(exc)) from exc
        if out is None:
            raise HTTPException(404, "no flight plan")
        return out

    @app.get("/api/vatsim/atc")
    async def vatsim_controllers() -> dict:
        try:
            return await asyncio.to_thread(vatsim_atc.current)
        except VatsimError as exc:
            raise HTTPException(503, str(exc)) from exc

    @app.get("/api/vatsim/airport/{code}")
    async def vatsim_airport(code: str) -> dict:
        """The VATSIM controllers and ATIS online for one airport (clicked on the map)."""
        a = airports.get(code) if airports is not None else None
        try:
            return await asyncio.to_thread(vatsim_atc.airport, code, (a.lat, a.lon) if a else None)
        except VatsimError as exc:
            raise HTTPException(503, str(exc)) from exc

    # ------------------------------------------------------------ diagrams
    @app.get("/api/diagrams")
    def diagrams_in(south: float, west: float, north: float, east: float) -> list[dict]:
        if not airports:
            return []
        return [{"ident": a.ident, "lat": a.lat, "lon": a.lon} for a in airports.airports_in(south, west, north, east)]

    @app.get("/api/airports/{code}/diagram")
    async def airport_diagram(code: str) -> dict:
        if diagrams is None:
            raise HTTPException(404, "airport diagrams unavailable")
        try:
            return await asyncio.to_thread(diagrams.get, code)
        except DiagramError as exc:
            raise HTTPException(503 if "unavailable" in str(exc) else 404, str(exc)) from exc

    # ------------------------------------------------------------- logbook
    @app.get("/api/flights")
    def flights() -> list[dict]:
        return logbook.list_flights()

    # ------------------------------------------------------------- hangar
    hangar = service.tracker.hangar

    def _hangar(change):
        try:
            return change()
        except AlreadyThere as exc:
            raise HTTPException(409, str(exc)) from exc
        except HangarError as exc:
            raise HTTPException(400, str(exc)) from exc

    @app.get("/api/hangar")
    def hangar_list() -> list[dict]:
        return hangar.list()

    @app.post("/api/hangar")
    def hangar_add(body: dict) -> dict:
        return _hangar(lambda: hangar.add(body.get("aircraft"), body.get("registration"), body.get("name")))

    @app.put("/api/hangar")
    def hangar_edit(body: dict) -> dict:
        """body: from {aircraft, registration (left out: every one of that type)}, to {aircraft,
        registration, name}, remember, merge (into one that's there already; else that's a 409)."""
        old, new = body.get("from"), body.get("to")
        if not isinstance(old, dict) or not isinstance(new, dict):
            raise HTTPException(400, "Which aircraft?")
        return _hangar(lambda: hangar.edit(
            old.get("aircraft"), old.get("registration"), new.get("aircraft"), new.get("registration"), new.get("name"),
            remember=bool(body.get("remember", True)), merge=bool(body.get("merge"))))

    @app.delete("/api/hangar")
    def hangar_remove(aircraft: str, registration: str = "") -> dict:
        _hangar(lambda: hangar.remove(aircraft, registration))
        return {"removed": True}

    # Flights from other trackers' exports: previewed first, then added.
    def _import_parse(body: dict) -> dict:
        text, name = body.get("text"), str(body.get("name") or "")[:120]
        if not isinstance(text, str) or not text.strip():
            raise HTTPException(400, "The file is empty.")
        if len(text) > 30_000_000:
            raise HTTPException(413, "That file is too big to import.")
        try:
            return importer.parse(text, airports, source=name)
        except importer.ImportFileError as exc:
            raise HTTPException(422, str(exc)) from exc

    @app.post("/api/import/preview")
    async def import_preview(body: dict) -> dict:
        def run() -> dict:
            got = _import_parse(body)
            existing = logbook.list_flights(limit=1_000_000)
            new = [f for f in got["flights"] if not importer.already_logged(f, existing)]
            return {"found": len(got["flights"]), "new": len(new), "complete": sum(f["status"] == "complete" for f in new),
                    "skipped": got["skipped"], "columns": got["columns"], "sample": new[:6],
                    "aircraft": importer.aircraft_in(new, hangar)}
        return await asyncio.to_thread(run)

    @app.post("/api/import")
    async def import_flights(body: dict) -> dict:
        def run() -> dict:
            got = _import_parse(body)
            try:
                importer.assign_aircraft(got["flights"], body.get("aircraft"), hangar)
            except importer.ImportFileError as exc:
                raise HTTPException(409, str(exc)) from exc
            only = settings is not None and settings.get().get("logbook_keep") == "complete"
            return {**importer.save(got["flights"], logbook, only_complete=only), "skipped": got["skipped"]}
        return await asyncio.to_thread(run)

    # The whole logbook as one file, and back.
    @app.get("/api/logbook/backup")
    async def logbook_backup() -> FileResponse:
        folder = Path(tempfile.mkdtemp(prefix="fstrack-"))
        try:
            await asyncio.to_thread(backup.save_copy, logbook, folder / "logbook.db")
        except Exception:
            shutil.rmtree(folder, ignore_errors=True)
            raise
        return FileResponse(folder / "logbook.db", media_type=BACKUP_TYPE,
                            filename=time.strftime("FSTrack logbook %Y-%m-%d.db"), headers={"Cache-Control": "no-store"},
                            background=BackgroundTask(shutil.rmtree, folder, ignore_errors=True))

    @app.post("/api/logbook/restore")
    async def logbook_restore(request: Request, check: bool = False) -> dict:
        """body: a backup file. With check, only says what's in it."""
        # A type other websites can't send here without asking first, which FSTrack never allows.
        if request.headers.get("content-type") != BACKUP_TYPE:
            raise HTTPException(415, "Send a logbook backup.")

        def run(path: Path) -> dict:
            if check:
                return {**backup.look_at(path), "now": len(logbook.list_flights(limit=1_000_000))}
            if service.tracker.flight_id is not None:
                raise HTTPException(409, "A flight is in progress. Restore the backup when it's over.")
            backup.look_at(path)  # before touching anything
            service.tracker.close_left_over()
            out = backup.restore(logbook, path, logbook.path.parent / "backups" if logbook.path else None)
            service.tracker.hangar.reload()
            return out

        folder = Path(tempfile.mkdtemp(prefix="fstrack-"))
        try:
            size = 0
            with (folder / "restore.db").open("wb") as f:
                async for part in request.stream():
                    size += len(part)
                    if size > MAX_BACKUP_BYTES:
                        raise HTTPException(413, "That file is too big to be a logbook backup.")
                    f.write(part)
            return await asyncio.to_thread(run, folder / "restore.db")
        except backup.BackupError as exc:
            raise HTTPException(422, str(exc)) from exc
        finally:
            shutil.rmtree(folder, ignore_errors=True)

    @app.get("/api/flights/not-complete")
    def not_complete() -> dict:
        return {"count": logbook.count_not_complete()}

    @app.delete("/api/flights/not-complete")
    def delete_not_complete() -> dict:
        return {"deleted": logbook.delete_not_complete()}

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

        async def until_gone() -> None:
            while (await ws.receive())["type"] != "websocket.disconnect":
                pass

        # Listened for, since a send only fails when there's something new to send: with no sim this would
        # go on after the page has gone, and FSTrack can't close while it does.
        gone = asyncio.create_task(until_gone())
        last = None
        try:
            while not gone.done():
                snap = json.dumps(snapshot())
                if snap != last:
                    await ws.send_text(snap)
                    last = snap
                await asyncio.wait({gone}, timeout=LIVE_INTERVAL_S)
        except (WebSocketDisconnect, RuntimeError):
            pass
        finally:
            gone.cancel()

    app.mount("/static", PageFiles(directory=STATIC), name="static")
    return app
