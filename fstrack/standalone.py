"""FSTrack's map API without a PC: used by the Android app when it isn't paired.

The app bundles the same web page and runs this module with Chaquopy (Python on Android). The
WebView hands every /api request to StandaloneApi.handle(), which answers it the way the PC
server (server.py) does, using the same modules: weather, VATSIM, airport data and diagrams,
SimBrief plans. There's no sim and no logbook here; those live on the PC.

Only the standard library is used, so nothing needs installing on the phone. The routes mirror
server.py; tests/test_standalone.py checks they give the same answers.
"""

from __future__ import annotations

import json
import logging
import re
import urllib.parse
from pathlib import Path

from . import __version__, simbrief
from .airports import AirportDB
from .diagrams import DiagramError, DiagramStore
from .navdata import NavData, pilot_route
from .sayintentions import SayIntentions
from .taxi import TaxiRoutes
from .plan import PlanManager, Settings, public_settings
from .vatsim import Vatsim, VatsimError
from .vatsim_atc import AirspaceData, VatsimATC
from .weather import Weather, WeatherError

log = logging.getLogger(__name__)

OFP_CSP = "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:"
JSON_TYPE = "application/json"


class ApiError(Exception):
    def __init__(self, status: int, detail: str):
        super().__init__(detail)
        self.status = status


def _box(q: dict) -> tuple[float, float, float, float]:
    try:
        return tuple(float(q[k]) for k in ("south", "west", "north", "east"))  # type: ignore[return-value]
    except (KeyError, ValueError) as exc:
        raise ApiError(422, "south, west, north and east are required numbers") from exc


def _ofp_page(html: str | None) -> tuple[int, str, str, dict]:
    if not html:
        raise ApiError(404, "no OFP text for this plan")
    page = ("<!DOCTYPE html><html><head><meta charset='utf-8'><style>body{background:#fff;color:#000;"
            "font:13px/1.25 'Courier New',monospace;margin:16px}pre{white-space:pre-wrap}</style></head>"
            f"<body>{html}</body></html>")
    return 200, "text/html", page, {"Content-Security-Policy": OFP_CSP}


class StandaloneApi:
    def __init__(self, data_dir: str | Path, *, airports: AirportDB | None = None, weather: Weather | None = None,
                 vatsim: Vatsim | None = None, vatsim_atc: VatsimATC | None = None,
                 diagrams: DiagramStore | None = None, plans: PlanManager | None = None,
                 settings: Settings | None = None, navdata: NavData | None = None,
                 sayintentions: SayIntentions | None = None):
        data_dir = Path(data_dir)
        data_dir.mkdir(parents=True, exist_ok=True)
        if airports is None:
            airports = AirportDB(data_dir / "airports.csv")
            airports.load_async()
        self.airports = airports
        self.settings = settings or Settings(data_dir / "settings.json")
        self.plans = plans or PlanManager(data_dir, self.settings)
        self.weather = weather or Weather()
        self.vatsim = vatsim or Vatsim()
        self.vatsim_atc = vatsim_atc or VatsimATC(self.vatsim, AirspaceData(data_dir / "vatsim"))
        self.diagrams = diagrams or DiagramStore(data_dir / "diagrams", airports)
        self.taxi = TaxiRoutes(airports, self.diagrams)
        self.navdata = navdata or NavData(airports.dir, nav_dirs=[])  # no X-Plane on a phone
        self.sayintentions = sayintentions or SayIntentions(
            dev_key=lambda: self.settings.get().get("sayintentions_dev_key", ""),
            account_key=lambda: self.settings.get().get("sayintentions_account_key", ""), airport=self._airport_pos)
        r = re.compile
        self.routes = [
            ("GET", r(r"/api/status"), self.status),
            ("GET", r(r"/api/settings"), lambda q, b: public_settings(self.settings.get())),
            ("PUT", r(r"/api/settings"), lambda q, b: public_settings(self.settings.update(b or {}))),
            ("GET", r(r"/api/sayintentions/airport/(?P<code>[^/]+)"),
             lambda q, b, code: self.sayintentions.airport(urllib.parse.unquote(code))),
            ("POST", r(r"/api/simbrief/import"), self.simbrief_import),
            ("GET", r(r"/api/plan"), self.plan),
            ("DELETE", r(r"/api/plan"), self.clear_plan),
            ("GET", r(r"/api/plan/ofp"), lambda q, b: _ofp_page(self.plans.get()[1])),
            ("GET", r(r"/api/simbrief/dispatch"), lambda q, b: {"url": simbrief.dispatch_url(None, None)}),
            ("GET", r(r"/api/airports/(?P<code>[^/]+)/diagram"), self.diagram),
            ("GET", r(r"/api/airports/(?P<code>[^/]+)"), self.airport),
            ("GET", r(r"/api/airport-codes"), lambda q, b: self.airports.icao_codes()),
            ("GET", r(r"/api/runways"), lambda q, b: [x.to_dict() for x in self.airports.runways_in(*_box(q))]),
            ("GET", r(r"/api/diagrams"), self.diagrams_in),
            ("GET", r(r"/api/wx/radar"), lambda q, b: self._wx(self.weather.radar, q.get("have") or "")),
            ("GET", r(r"/api/wx/metars"), lambda q, b: self._wx(self.weather.metars, *_box(q))),
            ("GET", r(r"/api/wx/sigmets"), lambda q, b: self._wx(self.weather.sigmets)),
            ("GET", r(r"/api/vatsim"), self.vatsim_pilots),
            ("GET", r(r"/api/vatsim/atc"), lambda q, b: self._vatsim(self.vatsim_atc.current)),
            ("GET", r(r"/api/vatsim/airport/(?P<code>[^/]+)"), self.vatsim_airport),
            ("GET", r(r"/api/vatsim/route/(?P<callsign>[^/]+)"), self.vatsim_route),
            # No sim here, so only VATSIM pilots have trails.
            ("GET", r(r"/api/trail/(?P<aircraft_id>[^/]+)"),
             lambda q, b, aircraft_id: {"points": self.taxi.apply(self.vatsim.full_trail(aircraft_id))}),
            ("GET", r(r"/api/flights"), lambda q, b: []),  # the logbook is on the PC
        ]

    def handle(self, method: str, path: str, query: str = "", body: str | None = None) -> tuple[int, str, str, dict]:
        """(status, content type, body, extra headers) for one request from the page."""
        method = method.upper()
        try:
            q = {k: v[-1] for k, v in urllib.parse.parse_qs(query or "").items()}
            data = json.loads(body) if body else None
            for m, pattern, fn in self.routes:
                match = pattern.fullmatch(path)
                if match and m == method:
                    result = fn(q, data, **match.groupdict()) if match.groupdict() else fn(q, data)
                    if isinstance(result, tuple):  # already a full response (the OFP page)
                        return result
                    return 200, JSON_TYPE, json.dumps(result), {}
            if any(p.fullmatch(path) for _, p, _ in self.routes):
                raise ApiError(405, "method not allowed")
            raise ApiError(404, "not found")
        except ApiError as exc:
            return exc.status, JSON_TYPE, json.dumps({"detail": str(exc)}), {}
        except ValueError as exc:  # a malformed body
            return 400, JSON_TYPE, json.dumps({"detail": str(exc)}), {}
        except Exception as exc:  # noqa: BLE001 - one bad request mustn't take the app down
            log.exception("Standalone API error on %s %s", method, path)
            return 500, JSON_TYPE, json.dumps({"detail": f"internal error: {exc}"}), {}

    # ---- endpoints
    def status(self, q, b) -> dict:
        """The same shape as the PC's live snapshot, with no sim and no flight."""
        return {
            "connected": False, "sim": None, "searching": [], "telemetry": None, "traffic": [], "events": [],
            "flight": {"phase": "idle", "flight_id": None, "dep_ident": None, "block_off": None, "takeoff": None, "landing": None,
                       "distance_nm": 0.0, "max_alt_ft": 0, "landing_vs_fpm": None, "landing_g": None, "landings": 0,
                       "plan_id": None, "callsign": None},
            "plan": self.plans.summary(), "progress": None, "version": __version__,
            "update": {"current": __version__, "available": False, "latest": None, "notes_url": None,
                       "can_self_update": False, "status": "idle", "progress": 0, "error": None, "checked_at": None},
            "standalone": True,
        }

    def simbrief_import(self, q, b) -> dict:
        try:
            return self.plans.import_latest()
        except simbrief.SimBriefError as exc:
            raise ApiError(400, str(exc)) from exc

    def plan(self, q, b) -> dict:
        plan, html = self.plans.get()
        if plan is None:
            raise ApiError(404, "no flight plan loaded")
        return {**plan, "has_ofp": bool(html)}

    def clear_plan(self, q, b) -> dict:
        self.plans.clear()
        return {"cleared": True}

    def _airport_pos(self, code: str) -> tuple[float, float] | None:
        a = self.airports.get(code)
        return (a.lat, a.lon) if a else None

    def airport(self, q, b, code: str) -> dict:
        a = self.airports.get(urllib.parse.unquote(code))
        if a is None:
            raise ApiError(404, "airport not found")
        return a.to_dict(full=True)

    def diagrams_in(self, q, b) -> list[dict]:
        return [{"ident": a.ident, "lat": a.lat, "lon": a.lon} for a in self.airports.airports_in(*_box(q))]

    def diagram(self, q, b, code: str) -> dict:
        try:
            return self.diagrams.get(urllib.parse.unquote(code))
        except DiagramError as exc:
            raise ApiError(503 if "unavailable" in str(exc) else 404, str(exc)) from exc

    @staticmethod
    def _wx(fn, *args):
        try:
            return fn(*args)
        except WeatherError as exc:
            raise ApiError(503, str(exc)) from exc

    def vatsim_airport(self, q, b, code: str) -> dict:
        a = self.airports.get(urllib.parse.unquote(code))
        return self._vatsim(self.vatsim_atc.airport, urllib.parse.unquote(code), (a.lat, a.lon) if a else None)

    def vatsim_pilots(self, q, b) -> dict:
        self.navdata.load_async()  # ready for when one is clicked
        return self._vatsim(self.vatsim.pilots_in, *_box(q), q.get("since"))

    def vatsim_route(self, q, b, callsign: str) -> dict:
        out = self._vatsim(pilot_route, urllib.parse.unquote(callsign), self.vatsim, self.airports, self.navdata)
        if out is None:
            raise ApiError(404, "no flight plan")
        return out

    @staticmethod
    def _vatsim(fn, *args):
        try:
            return fn(*args)
        except VatsimError as exc:
            raise ApiError(503, str(exc)) from exc
