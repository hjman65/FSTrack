"""Live weather from free, key-less sources, cached so the map doesn't hammer them.

- Radar:   RainViewer (https://www.rainviewer.com/api.html) where weather radars reach. Free tiles go
  up to zoom 7. Everywhere else (the oceans, much of the world) NOAA's global forecast model, as a
  radar would see it (gfs.py).
- METARs:  aviationweather.gov (NOAA), with flight category (VFR/MVFR/IFR/LIFR).
- SIGMETs: aviationweather.gov, US SIGMETs/AIRMETs and international SIGMETs.
"""

from __future__ import annotations

import json
import logging
import math
import threading
import time
import urllib.parse
import urllib.request

from . import __version__
from .gfs import GfsError, GfsRadar

log = logging.getLogger(__name__)

RAINVIEWER_URL = "https://api.rainviewer.com/public/weather-maps.json"
RADAR_MAX_ZOOM = 7
AWC_URL = "https://aviationweather.gov/api/data/"
METAR_MAX_BOX_DEG = 80  # the API returns at most ~400 stations, plenty for an overview
METAR_FIELDS = ("icaoId", "name", "lat", "lon", "rawOb", "fltCat", "wdir", "wspd", "wgst", "visib", "temp",
                "dewp", "altim", "obsTime", "wxString")


class WeatherError(Exception):
    pass


def _get_json(url: str, timeout: float = 20.0):
    req = urllib.request.Request(url, headers={"User-Agent": f"FSTrack/{__version__}", "Accept": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:  # noqa: S310 - fixed https hosts
            body = r.read()
    except Exception as exc:  # noqa: BLE001
        raise WeatherError(f"weather service unavailable: {exc}") from exc
    if not body.strip():
        return None  # aviationweather.gov answers 204/empty when there's nothing to report
    try:
        return json.loads(body)
    except ValueError as exc:
        raise WeatherError("weather service sent something unreadable") from exc


class Weather:
    def __init__(self, get_json=_get_json, radar: GfsRadar | None = None):
        self._get = get_json
        self._radar = radar or GfsRadar()
        self._cache: dict[str, tuple[float, object]] = {}
        self._lock = threading.Lock()

    def _cached(self, key: str, ttl: float, fetch):
        now = time.time()
        with self._lock:
            hit = self._cache.get(key)
            if hit and now - hit[0] < ttl:
                return hit[1]
        try:
            value = fetch()
        except WeatherError:
            if hit:  # serve stale data rather than nothing
                return hit[1]
            raise
        with self._lock:
            self._cache[key] = (now, value)
            if len(self._cache) > 500:  # drop the oldest entries
                for k, _ in sorted(self._cache.items(), key=lambda kv: kv[1][0])[:250]:
                    self._cache.pop(k, None)
        return value

    def _stations(self) -> dict:
        """The newest picture from the world's weather radars."""
        def fetch():
            d = self._get(RAINVIEWER_URL) or {}
            frames = [f for f in (d.get("radar") or {}).get("past") or [] if "path" in f]
            if not d.get("host") or not frames:
                raise WeatherError("no radar frames available")
            return {"host": d["host"], "path": frames[-1]["path"], "time": frames[-1]["time"], "max_zoom": RADAR_MAX_ZOOM}

        return self._cached("radar", 300, fetch)

    def radar(self, have: str = "") -> dict:
        """Rain and snow: "radar" is the weather radars' newest picture, "frames" the forecast
        pictures for where no radar reaches (see GfsRadar). With one of the two unavailable, the
        other does. Forecast pictures the page already has (`have`: their times, with commas) come
        without the picture itself."""
        try:
            stations = self._stations()
        except WeatherError:
            stations = None
        try:
            d = self._radar.get()
        except GfsError as exc:
            if stations is None:
                raise WeatherError(str(exc)) from exc
            return {"frames": [], "radar": stations}
        had = set(have.split(","))
        return {**d, "radar": stations,
                "frames": [{k: v for k, v in f.items() if k != "png" or str(f["time"]) not in had} for f in d["frames"]]}

    def metars(self, south: float, west: float, north: float, east: float) -> list[dict]:
        if north - south > METAR_MAX_BOX_DEG or (east - west) % 360 > METAR_MAX_BOX_DEG:
            raise WeatherError("Zoom in to see METARs")
        # Snap to a 2-degree grid so panning around reuses cached results.
        s, w = math.floor(south / 2) * 2, math.floor(west / 2) * 2
        n, e = math.ceil(north / 2) * 2, math.ceil(east / 2) * 2
        key = f"metar:{s},{w},{n},{e}"

        def fetch():
            # The default window misses stations that only report hourly: ask for 2 hours
            # and keep each station's newest report.
            q = urllib.parse.urlencode({"bbox": f"{s},{w},{n},{e}", "format": "json", "hours": 2})
            rows = self._get(f"{AWC_URL}metar?{q}") or []
            latest: dict[str, dict] = {}
            for r in rows:
                sid = r.get("icaoId")
                if sid and r.get("lat") is not None and (sid not in latest or (r.get("obsTime") or 0) > (latest[sid].get("obsTime") or 0)):
                    latest[sid] = r
            return [{k: r.get(k) for k in METAR_FIELDS} for r in latest.values()]

        return self._cached(key, 300, fetch)

    def sigmets(self) -> dict:
        def fetch():
            features = []
            for kind, endpoint in (("US", "airsigmet"), ("INTL", "isigmet")):
                try:
                    fc = self._get(f"{AWC_URL}{endpoint}?format=geojson") or {}
                except WeatherError as exc:
                    log.debug("%s unavailable: %s", endpoint, exc)
                    continue
                for f in fc.get("features") or []:
                    if not f.get("geometry"):
                        continue
                    p = f.get("properties") or {}
                    features.append({
                        "type": "Feature",
                        "geometry": f["geometry"],
                        "properties": {
                            "region": kind,
                            "type": p.get("airSigmetType") or "SIGMET",
                            "hazard": p.get("hazard") or "",
                            "qualifier": p.get("qualifier") or "",
                            "fir": p.get("firName") or p.get("icaoId") or "",
                            "from": p.get("validTimeFrom"),
                            "to": p.get("validTimeTo"),
                            "base_ft": p.get("base") if p.get("base") is not None else p.get("altitudeLow1"),
                            "top_ft": p.get("top") if p.get("top") is not None else p.get("altitudeHi2"),
                            "raw": p.get("rawSigmet") or p.get("rawAirSigmet") or "",
                        },
                    })
            return {"type": "FeatureCollection", "features": features}  # empty is fine: none in force

        return self._cached("sigmet", 600, fetch)
