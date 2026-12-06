"""Airport diagrams (taxiways, aprons, gates, terminals) from OpenStreetMap.

Fetched once per airport from the Overpass API and cached on disk for 30 days.
Runways are not included: FSTrack draws those from the OurAirports data, which
also carries runway idents and the SimBrief planned runway.

Map data © OpenStreetMap contributors, available under the ODbL.
"""

from __future__ import annotations

import json
import logging
import math
import threading
import time
import urllib.parse
import urllib.request
from pathlib import Path

from . import __version__
from .airports import AirportDB, Airport
from .models import haversine_nm

log = logging.getLogger(__name__)

# The main server is the most reliable but can take 30+ s; the mirrors are often down or
# answer "200 OK" with an HTML error page, so every reply is checked before it's used.
OVERPASS_URLS = (
    "https://overpass-api.de/api/interpreter",
    "https://overpass.kumi.systems/api/interpreter",
    "https://maps.mail.ru/osm/tools/overpass/api/interpreter",
)
CACHE_DAYS = 30
FAILURE_RETRY_S = 180
DEFAULT_RADIUS_KM = 3.0
MAX_RADIUS_KM = 8.0
LINE_KINDS = {"taxiway", "taxilane", "holding_position", "parking_position", "stopway"}
AREA_KINDS = {"apron", "terminal", "hangar", "helipad"}
POINT_KINDS = {"gate", "parking_position", "holding_position", "helipad"}

QUERY = """[out:json][timeout:40];
(
  way["aeroway"~"^(taxiway|taxilane|apron|terminal|hangar|holding_position|parking_position|helipad)$"]({bbox});
  relation["aeroway"~"^(apron|terminal|hangar)$"]({bbox});
  node["aeroway"~"^(gate|parking_position|holding_position|helipad)$"]({bbox});
);
out geom;"""


class DiagramError(Exception):
    pass


def _overpass(query: str, timeout: float = 120.0) -> dict:
    last: Exception | None = None
    for url in OVERPASS_URLS:
        req = urllib.request.Request(
            url,
            data=urllib.parse.urlencode({"data": query}).encode(),
            headers={"User-Agent": f"FSTrack/{__version__}"},
        )
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:  # noqa: S310 - fixed https hosts
                data = json.load(r)
            if not isinstance(data, dict) or not isinstance(data.get("elements"), list):
                raise ValueError("reply has no map data")
            if "error" in str(data.get("remark", "")).lower():
                raise ValueError(f"server error: {data['remark'][:120]}")
            return data
        except Exception as exc:  # noqa: BLE001 - busy (429/504), down, or an error page: try the next one
            last = exc
            log.debug("Overpass %s failed: %s", url, exc)
    raise DiagramError(f"OpenStreetMap data unavailable: {last}")


# --------------------------------------------------------------- conversion
def _coords(geometry: list[dict]) -> list[list[float]]:
    return [[round(p["lon"], 7), round(p["lat"], 7)] for p in geometry or [] if "lat" in p]


def _stitch(segments: list[list[list[float]]]) -> list[list[list[float]]]:
    """Join open way segments that share end points into closed rings."""
    segs = [s[:] for s in segments if len(s) >= 2]
    rings = []
    while segs:
        ring = segs.pop(0)
        changed = True
        while ring[0] != ring[-1] and changed:
            changed = False
            for i, s in enumerate(segs):
                if s[0] == ring[-1]:
                    ring += s[1:]
                elif s[-1] == ring[-1]:
                    ring += s[::-1][1:]
                elif s[-1] == ring[0]:
                    ring = s[:-1] + ring
                elif s[0] == ring[0]:
                    ring = s[::-1][:-1] + ring
                else:
                    continue
                segs.pop(i)
                changed = True
                break
        if len(ring) >= 4 and ring[0] == ring[-1]:
            rings.append(ring)
    return rings


def _width_m(tags: dict) -> float | None:
    try:
        return float(str(tags.get("width", "")).split()[0].replace(",", "."))
    except (ValueError, IndexError):
        return None


def to_geojson(osm: dict) -> dict:
    features = []
    for el in osm.get("elements", []):
        tags = el.get("tags") or {}
        kind = tags.get("aeroway")
        if not kind:
            continue
        props = {"kind": kind, "ref": tags.get("ref") or None, "name": tags.get("name") or None,
                 "width": _width_m(tags)}
        geom = None
        if el["type"] == "node" and kind in POINT_KINDS:
            geom = {"type": "Point", "coordinates": [round(el["lon"], 7), round(el["lat"], 7)]}
        elif el["type"] == "way":
            c = _coords(el.get("geometry"))
            if len(c) < 2:
                continue
            closed = len(c) >= 4 and c[0] == c[-1]
            if closed and (kind in AREA_KINDS or tags.get("area") == "yes"):
                geom = {"type": "Polygon", "coordinates": [c]}
            elif kind in LINE_KINDS:
                geom = {"type": "LineString", "coordinates": c}
            elif closed:
                geom = {"type": "Polygon", "coordinates": [c]}
        elif el["type"] == "relation":
            outers = [_coords(m.get("geometry")) for m in el.get("members", [])
                      if m.get("type") == "way" and m.get("role") in ("outer", "")]
            rings = _stitch(outers)
            if rings:
                geom = {"type": "MultiPolygon", "coordinates": [[r] for r in rings]}
        if geom:
            features.append({"type": "Feature", "geometry": geom, "properties": props})
    return {"type": "FeatureCollection", "features": features,
            "attribution": "© OpenStreetMap contributors (ODbL)"}


# -------------------------------------------------------------------- store
class DiagramStore:
    def __init__(self, cache_dir: Path, airports: AirportDB, fetch=_overpass):
        self.dir = cache_dir
        self.airports = airports
        self._fetch = fetch
        self._lock = threading.Lock()  # one Overpass request at a time, to be a good citizen
        self._failed: dict[str, float] = {}

    def _bbox(self, a: Airport) -> str:
        """Box around the airport, big enough for its longest runway plus aprons."""
        radius_km = DEFAULT_RADIUS_KM
        for rw in a.runways:
            for la, lo in ((rw.le_lat, rw.le_lon), (rw.he_lat, rw.he_lon)):
                if la is not None and lo is not None:
                    radius_km = max(radius_km, haversine_nm(a.lat, a.lon, la, lo) * 1.852 + 1.5)
        radius_km = min(radius_km, MAX_RADIUS_KM)
        dlat = radius_km / 111.32
        dlon = radius_km / (111.32 * max(0.1, math.cos(math.radians(a.lat))))
        return f"{a.lat - dlat:.5f},{a.lon - dlon:.5f},{a.lat + dlat:.5f},{a.lon + dlon:.5f}"

    def get(self, code: str) -> dict:
        a = self.airports.get(code)
        if a is None:
            raise DiagramError("unknown airport")
        safe = "".join(ch for ch in a.ident if ch.isalnum()) or "airport"
        path = self.dir / f"{safe}.geojson"
        if path.exists() and time.time() - path.stat().st_mtime < CACHE_DAYS * 86400:
            return json.loads(path.read_text(encoding="utf-8"))
        if time.time() - self._failed.get(a.ident, 0) < FAILURE_RETRY_S:
            raise DiagramError("OpenStreetMap data unavailable, try again later")
        with self._lock:
            if path.exists() and time.time() - path.stat().st_mtime < CACHE_DAYS * 86400:
                return json.loads(path.read_text(encoding="utf-8"))  # fetched while we waited
            try:
                osm = self._fetch(QUERY.replace("{bbox}", self._bbox(a)))
            except DiagramError:
                self._failed[a.ident] = time.time()
                if path.exists():  # stale beats nothing
                    return json.loads(path.read_text(encoding="utf-8"))
                raise
            gj = to_geojson(osm)
            gj["airport"] = a.ident
            self.dir.mkdir(parents=True, exist_ok=True)
            tmp = path.with_suffix(".part")
            tmp.write_text(json.dumps(gj, separators=(",", ":")), encoding="utf-8")
            tmp.replace(path)
            log.info("Airport diagram for %s: %d features", a.ident, len(gj["features"]))
            return gj
