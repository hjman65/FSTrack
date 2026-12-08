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
import threading
import time
import urllib.request
from collections.abc import Callable

from . import __version__
from .trails import Trails

log = logging.getLogger(__name__)

STATUS_URL = "https://status.vatsim.net/status.json"  # lists the current data feed URL(s)
DEFAULT_DATA_URL = "https://data.vatsim.net/v3/vatsim-data.json"
REFRESH_S = 15.0  # how often VATSIM regenerates the feed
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
    def __init__(self, get_json=_get_json, clock=time.time):
        self._get = get_json
        self._clock = clock
        self._lock = threading.Lock()  # one fetch at a time; other requests wait for its result
        self._pilots: list[dict] = []
        self._atc: list[dict] = []
        self._updated: str | None = None
        self._fetched_at = float("-inf")
        self._error: str | None = None  # last failure, while there's no data to show instead
        self._data_url = DEFAULT_DATA_URL
        self._status_at = float("-inf")
        self.trails = Trails(min_nm=0.5)  # positions from each feed fetch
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
        """Fetch the feed if it's older than REFRESH_S. Keeps serving old data if VATSIM is down."""
        with self._lock:
            if self._clock() - self._fetched_at < REFRESH_S:
                if self._error and not self._pilots:
                    raise VatsimError(self._error)
                return
            try:
                data = self._get(self._feed_url())
                pilots = [p for p in map(_pilot, data.get("pilots") or []) if p]
                atc = [c for c in (_controller(c) for c in data.get("controllers") or []) if c]
                atc += [c for c in (_controller(c, atis=True) for c in data.get("atis") or []) if c]
                updated = (data.get("general") or {}).get("update_timestamp")
            except (VatsimError, AttributeError) as exc:
                if not self._pilots:
                    self._fetched_at = self._clock() - REFRESH_S + 5  # retry in 5 s, not on every request
                    self._error = str(exc)
                    raise VatsimError(self._error) from exc
                log.info("Keeping the previous VATSIM data: %s", exc)
                self._fetched_at = self._clock()
                return
            self._pilots, self._atc, self._updated = pilots, atc, updated
            self._fetched_at, self._error = self._clock(), None
            self.trails.update((p["id"], p["lat"], p["lon"]) for p in pilots)

    def record_in_background(self, enabled: Callable[[], bool]) -> None:
        """Keep fetching the feed while enabled() says so, so every pilot's trail is recorded from
        when FSTrack starts, not from when someone switches the VATSIM layer on.

        VATSIM keeps no position history, so this is the only way to draw a pilot's line back to
        their departure. While a map shows VATSIM it fetches every 15 s anyway; otherwise this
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

    def atc(self) -> tuple[str | None, list[dict]]:
        """(feed timestamp, every online controller and ATIS station)."""
        self._refresh()
        return self._updated, self._atc

    def pilots_in(self, south: float, west: float, north: float, east: float) -> dict:
        """Pilots inside a map view. West may be greater than east across the date line."""
        self._refresh()
        whole_world = east - west >= 360
        w, e = _lon(west), _lon(east)

        def inside(p: dict) -> bool:
            if not south <= p["lat"] <= north:
                return False
            if whole_world:
                return True
            return w <= p["lon"] <= e if w <= e else (p["lon"] >= w or p["lon"] <= e)

        found = [p for p in self._pilots if inside(p)]
        return {"updated": self._updated, "total": len(found), "pilots": found[:MAX_PILOTS]}
