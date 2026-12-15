"""Live VATSIM pilots from VATSIM's public data feed (https://vatsim.dev/api/data-api).

The feed lists every connected pilot worldwide and is regenerated every 15 seconds, so it is
fetched at most that often, only while someone has the VATSIM overlay on, and the map is sent
just the pilots inside its view. Pilots and controllers keep the name they chose to show on
VATSIM, as VATSIM maps do; VATSIM IDs are dropped.
"""

from __future__ import annotations

import gzip
import json
import logging
import re
import threading
import time
from datetime import datetime, timezone
import urllib.error
import urllib.parse
import urllib.request
from collections.abc import Callable

from . import __version__
from .models import haversine_nm
from .trails import Trails

log = logging.getLogger(__name__)

STATUS_URL = "https://status.vatsim.net/status.json"  # lists the current data feed URL(s)
DEFAULT_DATA_URL = "https://data.vatsim.net/v3/vatsim-data.json"
REFRESH_S = 15.0  # how often VATSIM regenerates the feed
# While a map shows VATSIM, ask whether the feed has changed this often. VATSIM's server answers
# "not modified" with an empty reply, so this costs almost nothing and picks up each new feed
# within seconds of it appearing, instead of up to 15 s late.
CHECK_S = 3.0
# FSTrack's own recorder (cloud/vatsim-recorder, a Cloudflare Worker) keeps every VATSIM pilot's
# positions round the clock, a point a minute for the last 20 hours, so a pilot's line can go
# back to their takeoff even if FSTrack wasn't open then. Empty: don't use it.
# Its source and deployment steps are in cloud/vatsim-recorder.
RECORDER_URL = "https://fstrack-vatsim-recorder.vatsim-recorder.workers.dev"
HISTORY_CACHE_S = 60.0
JOIN_GAP_S = 20 * 60  # the recorder's history and FSTrack's own trail must be the same flight:
JOIN_JUMP_NM = 50.0  # no longer apart than this in time or distance
BACKGROUND_REFRESH_S = 60.0  # recording trails while no map is showing VATSIM
BACKGROUND_TICK_S = 5.0
STATUS_REFRESH_S = 6 * 3600
MAX_PILOTS = 1000  # per map request
ON_GROUND_KT = 40


class VatsimError(Exception):
    pass


def _get_json(url: str, timeout: float = 20.0):
    req = urllib.request.Request(url, headers={
        "User-Agent": f"FSTrack/{__version__}", "Accept": "application/json", "Accept-Encoding": "gzip",
    })
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:  # noqa: S310 - fixed https hosts
            body = r.read()
            if r.headers.get("Content-Encoding") == "gzip":
                body = gzip.decompress(body)
        return json.loads(body)
    except Exception as exc:  # noqa: BLE001
        raise VatsimError(f"VATSIM data unavailable: {exc}") from exc


def _get_feed(url: str, since: str | None, timeout: float = 20.0) -> tuple[dict | None, str | None]:
    """(data, Last-Modified) of the feed, or (None, since) if it hasn't changed since `since`."""
    headers = {"User-Agent": f"FSTrack/{__version__}", "Accept": "application/json", "Accept-Encoding": "gzip"}
    if since:
        headers["If-Modified-Since"] = since
    try:
        with urllib.request.urlopen(urllib.request.Request(url, headers=headers), timeout=timeout) as r:  # noqa: S310
            body = r.read()
            if r.headers.get("Content-Encoding") == "gzip":
                body = gzip.decompress(body)
            return json.loads(body), r.headers.get("Last-Modified")
    except urllib.error.HTTPError as exc:
        if exc.code == 304:
            return None, since
        raise VatsimError(f"VATSIM data unavailable: {exc}") from exc
    except Exception as exc:  # noqa: BLE001
        raise VatsimError(f"VATSIM data unavailable: {exc}") from exc


def _get_history(callsign: str, timeout: float = 5.0) -> list[list[float]]:
    """A pilot's latest flight from FSTrack's recorder, as trail points [lat, lon, t, ground, heading, kt, ft]."""
    url = f"{RECORDER_URL}/track/{urllib.parse.quote(callsign, safe='')}"
    req = urllib.request.Request(url, headers={"User-Agent": f"FSTrack/{__version__}", "Accept": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:  # noqa: S310 - fixed https host
            return list(json.loads(r.read()).get("points") or [])
    except Exception as exc:  # noqa: BLE001
        raise VatsimError(f"VATSIM history unavailable: {exc}") from exc


def _sample(p: dict) -> dict:
    """The parts of a pilot's earlier position the map needs to move them along their path."""
    return {k: p[k] for k in ("lat", "lon", "alt_ft", "heading", "ground_speed_kt", "reported")}


def _epoch(stamp) -> float | None:
    """VATSIM's "2026-12-07T21:59:18.1234567Z" as Unix time (seconds are enough)."""
    try:
        return datetime.strptime(str(stamp)[:19], "%Y-%m-%dT%H:%M:%S").replace(tzinfo=timezone.utc).timestamp()
    except ValueError:
        return None


def _planned_alt(text) -> int | None:
    """A flight plan's cruise altitude in feet: "35000", "FL350", "F350" or "A045" (hundreds of
    feet), or None for anything else ("VFR", empty)."""
    m = re.fullmatch(r"(FL|F|A)?(\d{2,5})", str(text or "").strip().upper())
    if not m:
        return None
    n = int(m.group(2))
    ft = n * 100 if m.group(1) or n < 1000 else n
    return ft if 0 < ft <= 60000 else None


def _pilot(p: dict) -> dict | None:
    try:
        lat, lon = float(p["latitude"]), float(p["longitude"])
    except (KeyError, TypeError, ValueError):
        return None
    fp = p.get("flight_plan") or {}
    gs = p.get("groundspeed") or 0
    return {
        "id": f"vatsim-{p.get('callsign', '')}",
        "callsign": p.get("callsign") or "",
        "name": (p.get("name") or "").strip(),
        "lat": lat,
        "lon": lon,
        "alt_ft": p.get("altitude") or 0,
        "heading": (p.get("heading") or 0) % 360,
        "ground_speed_kt": gs,
        "on_ground": gs < ON_GROUND_KT,
        "squawk": p.get("transponder") or "",
        "type": fp.get("aircraft_short") or "",
        "departure": fp.get("departure") or "",
        "arrival": fp.get("arrival") or "",
        "rules": {"I": "IFR", "V": "VFR"}.get(fp.get("flight_rules") or "", ""),
        "planned_alt_ft": _planned_alt(fp.get("altitude")),
        # When this position was reported: the map moves each pilot on from here between feeds.
        "reported": _epoch(p.get("last_updated")),
    }


def _plan(fp: dict) -> dict:
    return {
        "departure": (fp.get("departure") or "").strip().upper(),
        "arrival": (fp.get("arrival") or "").strip().upper(),
        "route": " ".join(str(fp.get("route") or "").split())[:2000],
        "rules": {"I": "IFR", "V": "VFR"}.get(fp.get("flight_rules") or "", ""),
        "altitude": str(fp.get("altitude") or ""),
    }


FACILITIES = {1: "FSS", 2: "DEL", 3: "GND", 4: "TWR", 5: "APP", 6: "CTR"}  # 0 = observer
UNUSED_FREQ = "199.998"  # what VATSIM shows for a position that isn't on a frequency


def _controller(c: dict, atis: bool = False) -> dict | None:
    """A controller or ATIS station. The name is the one the member chose to show on VATSIM."""
    facility = "ATIS" if atis else FACILITIES.get(c.get("facility"))
    callsign = c.get("callsign") or ""
    if not facility or not callsign or c.get("frequency") in (None, "", UNUSED_FREQ):
        return None
    return {
        "callsign": callsign,
        "name": (c.get("name") or "").strip(),
        "facility": facility,
        "frequency": c["frequency"],
        "info": "\n".join(line for line in (c.get("text_atis") or []) if line),
        "atis_code": (c.get("atis_code") or "") if atis else "",
        "online_since": c.get("logon_time") or "",
    }


def _lon(x: float) -> float:
    return (x + 180) % 360 - 180


class Vatsim:
    def __init__(self, get_json=_get_json, clock=time.time, get_feed=None, get_history=None):
        self._get = get_json
        # Tests pass their own; by default the recorder, if FSTrack has one.
        self._get_history = get_history or (_get_history if RECORDER_URL else None)
        self._history: dict[str, tuple[float, list]] = {}  # callsign -> (fetched at, points)
        self._history_lock = threading.Lock()
        if get_feed is None:  # tests pass a plain get_json: fetch the feed with it, unconditionally
            get_feed = _get_feed if get_json is _get_json else (lambda url, since: (get_json(url), None))
        self._get_feed = get_feed
        self._last_modified: str | None = None
        self._clock = clock
        self._lock = threading.Lock()  # one fetch at a time; other requests wait for its result
        self._pilots: list[dict] = []
        self._plans: dict[str, dict] = {}  # callsign -> filed flight plan (route text and airports)
        self._atc: list[dict] = []
        self._updated: str | None = None
        self._fetched_at = float("-inf")
        self._error: str | None = None  # last failure, while there's no data to show instead
        self._data_url = DEFAULT_DATA_URL
        self._status_at = float("-inf")
        # Every report that moved (~40 m), so taxiing keeps its turns; reports are 15 s apart.
        self.trails = Trails(min_nm=0.02, max_points=600)
        self._stop = threading.Event()

    def _feed_url(self) -> str:
        if self._clock() - self._status_at >= STATUS_REFRESH_S:
            self._status_at = self._clock()
            try:
                urls = self._get(STATUS_URL)["data"]["v3"]
                if urls and urls[0].startswith("https://"):
                    self._data_url = urls[0]
            except (VatsimError, KeyError, TypeError, IndexError) as exc:
                log.info("VATSIM status unavailable, using the default feed URL: %s", exc)
        return self._data_url

    def _refresh(self) -> None:
        """Check for a new feed if we last did CHECK_S ago. Keeps serving old data if VATSIM is down."""
        with self._lock:
            if self._clock() - self._fetched_at < CHECK_S:
                if self._error and not self._pilots:
                    raise VatsimError(self._error)
                return
            try:
                data, last_modified = self._get_feed(self._feed_url(), self._last_modified if self._pilots else None)
                if data is None:  # not modified
                    self._fetched_at = self._clock()
                    return
                pilots = [p for p in map(_pilot, data.get("pilots") or []) if p]
                plans = {p.get("callsign"): _plan(p["flight_plan"]) for p in data.get("pilots") or []
                         if isinstance(p, dict) and p.get("callsign") and isinstance(p.get("flight_plan"), dict)}
                atc = [c for c in (_controller(c) for c in data.get("controllers") or []) if c]
                atc += [c for c in (_controller(c, atis=True) for c in data.get("atis") or []) if c]
                updated = (data.get("general") or {}).get("update_timestamp")
            except (VatsimError, AttributeError) as exc:
                if not self._pilots:
                    self._fetched_at = self._clock() - CHECK_S + 5  # retry in 5 s, not on every request
                    self._error = str(exc)
                    raise VatsimError(self._error) from exc
                log.info("Keeping the previous VATSIM data: %s", exc)
                self._fetched_at = self._clock()
                return
            # Each pilot's previous position, so the map can move them along the path between the
            # two from the moment it opens (VATSIM itself only gives the latest).
            old = {p["id"]: p for p in self._pilots}
            for p in pilots:
                o = old.get(p["id"])
                p["prev"] = (_sample(o) if o["reported"] != p["reported"] else o["prev"]) if o else None
            self._pilots, self._atc, self._updated, self._plans = pilots, atc, updated, plans
            self._fetched_at, self._error, self._last_modified = self._clock(), None, last_modified
            now = self._clock()
            self.trails.update((p["id"], p["lat"], p["lon"], p["reported"] or now, p["on_ground"], p["heading"],
                                p["ground_speed_kt"], p["alt_ft"]) for p in pilots)

    def record_in_background(self, enabled: Callable[[], bool]) -> None:
        """Keep fetching the feed while enabled() says so, so every pilot's trail is recorded from
        when FSTrack starts, not from when someone switches the VATSIM layer on.

        VATSIM keeps no position history, so this is the only way to draw a pilot's line back to
        their departure. While a map shows VATSIM it checks every CHECK_S anyway; otherwise this
        fetches every BACKGROUND_REFRESH_S: the gzipped feed is ~0.3 MB, so ~20 MB an hour.
        """
        def run() -> None:
            while not self._stop.wait(BACKGROUND_TICK_S):
                self.background_tick(enabled)

        threading.Thread(target=run, name="vatsim-recorder", daemon=True).start()

    def background_tick(self, enabled: Callable[[], bool]) -> bool:
        """Fetch the feed if recording is on and nobody has for BACKGROUND_REFRESH_S. True if it tried."""
        try:
            if not enabled() or self._clock() - self._fetched_at < BACKGROUND_REFRESH_S:
                return False
            self._refresh()
        except VatsimError as exc:
            log.debug("Background VATSIM fetch failed: %s", exc)
        except Exception:  # noqa: BLE001 - never let the recorder thread die
            log.exception("Background VATSIM recording failed")
        return True

    def stop(self) -> None:
        self._stop.set()

    def history(self, callsign: str) -> list[list[float]]:
        """A pilot's flight so far from FSTrack's recorder, cached for a minute. [] if unavailable."""
        if not self._get_history or not callsign:
            return []
        now = self._clock()
        with self._history_lock:
            hit = self._history.get(callsign)
            if hit and now - hit[0] < HISTORY_CACHE_S:
                return hit[1]
        try:
            points = self._get_history(callsign)
        except VatsimError as exc:
            log.info("%s", exc)
            points = []  # cached too: don't ask again on every redraw while it's down
        with self._history_lock:
            self._history = {k: v for k, v in self._history.items() if now - v[0] < HISTORY_CACHE_S}
            self._history[callsign] = (now, points)
        return points

    def full_trail(self, pilot_id: str) -> list[list[float]]:
        """Where a VATSIM pilot has been: the recorder's history (a point a minute, from their
        takeoff) up to where FSTrack's own trail (every report, since FSTrack saw them) begins."""
        own = self.trails.get(pilot_id)
        history = self.history(pilot_id.removeprefix("vatsim-"))
        if not history:
            return own
        if not own:
            return history
        first = own[0]
        earlier = [p for p in history if p[2] < first[2] - 1]
        if not earlier:
            return own
        last = earlier[-1]
        if first[2] - last[2] > JOIN_GAP_S or haversine_nm(last[0], last[1], first[0], first[1]) > JOIN_JUMP_NM:
            return own  # not the same flight
        return earlier + own

    def flight_plan(self, callsign: str) -> dict | None:
        """The flight plan a pilot filed, as of the latest feed (fetching it if it's old)."""
        self._refresh()
        return self._plans.get(callsign)

    def atc(self) -> tuple[str | None, list[dict]]:
        """(feed timestamp, every online controller and ATIS station)."""
        self._refresh()
        return self._updated, self._atc

    def pilots_in(self, south: float, west: float, north: float, east: float, since: str | None = None) -> dict:
        """Pilots inside a map view. West may be greater than east across the date line.

        A map that already has the feed `since` (its "updated") for this view gets a short
        "unchanged" answer instead of the same pilots again.
        """
        self._refresh()
        if since and since == self._updated:
            return {"updated": self._updated, "now": self._clock(), "unchanged": True}
        whole_world = east - west >= 360
        w, e = _lon(west), _lon(east)

        def inside(p: dict) -> bool:
            if not south <= p["lat"] <= north:
                return False
            if whole_world:
                return True
            return w <= p["lon"] <= e if w <= e else (p["lon"] >= w or p["lon"] <= e)

        found = [p for p in self._pilots if inside(p)]
        # "now" lets the map work out how old each position is without trusting the device's clock.
        return {"updated": self._updated, "now": self._clock(), "total": len(found), "pilots": found[:MAX_PILOTS]}
