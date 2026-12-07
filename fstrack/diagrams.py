"""Airport diagrams (taxiways, aprons, gates, terminals) from OpenStreetMap.

A basic diagram comes at once from OpenFreeMap's vector tiles; the full one, with hold-short
lines, stands and terminals, from the Overpass API in the background. Both are cached on
disk for 30 days.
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
from collections import deque
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from . import __version__
from .airports import AirportDB, Airport
from .models import haversine_nm
from .vector_tiles import layer_geojson, tiles_covering

log = logging.getLogger(__name__)

# The main server is the most reliable but can take 30+ s; the mirrors are often down or
# answer "200 OK" with an HTML error page, so every reply is checked before it's used.
OVERPASS_URLS = (
    "https://overpass-api.de/api/interpreter",
    "https://overpass.kumi.systems/api/interpreter",
    "https://maps.mail.ru/osm/tools/overpass/api/interpreter",
)
TILEJSON_URL = "https://tiles.openfreemap.org/planet"  # names the current tile set's URL
TILEJSON_MAX_AGE_S = 86400
TILE_ZOOM = 14  # the most detailed zoom: gates and every taxiway name
TILE_WORKERS = 12
MAX_TILES = 150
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


def _overpass(query: str, timeout: float = 60.0) -> dict:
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


# ------------------------------------------------------- OpenFreeMap tiles
def _http_get(url: str, timeout: float = 20.0) -> bytes:
    req = urllib.request.Request(url, headers={"User-Agent": f"FSTrack/{__version__}"})
    with urllib.request.urlopen(req, timeout=timeout) as r:  # noqa: S310 - fixed https hosts
        return r.read()


class OpenFreeMapTiles:
    """Airport features from OpenFreeMap's OpenStreetMap vector tiles: fast and always up.

    The tiles' "aeroway" layer (OpenMapTiles schema) has taxiways with their names, aprons
    and gates with their numbers, but no hold-short lines, stands or terminals: those
    come from Overpass when it answers (see DiagramStore).
    """

    def __init__(self, get=_http_get, clock=time.time):
        self._get = get
        self._clock = clock
        self._template: str | None = None
        self._template_at = float("-inf")
        self._lock = threading.Lock()

    def _tile_url(self) -> str:
        with self._lock:
            if self._template is None or self._clock() - self._template_at > TILEJSON_MAX_AGE_S:
                try:
                    tiles = json.loads(self._get(TILEJSON_URL))["tiles"]
                    if not tiles or not str(tiles[0]).startswith("https://"):
                        raise ValueError("no tile URL")
                    self._template, self._template_at = tiles[0], self._clock()
                except Exception as exc:  # noqa: BLE001
                    if self._template is None:
                        raise DiagramError(f"map tiles unavailable: {exc}") from exc
            return self._template

    def features(self, south: float, west: float, north: float, east: float) -> list[dict]:
        tiles = tiles_covering(south, west, north, east, TILE_ZOOM)
        if len(tiles) > MAX_TILES:
            raise DiagramError("airport area too large")
        template = self._tile_url()

        def one(xy):
            x, y = xy
            url = template.replace("{z}", str(TILE_ZOOM)).replace("{x}", str(x)).replace("{y}", str(y))
            return layer_geojson(self._get(url), "aeroway", TILE_ZOOM, x, y)

        try:
            with ThreadPoolExecutor(max_workers=TILE_WORKERS) as pool:
                parts = list(pool.map(one, tiles))
        except DiagramError:
            raise
        except Exception as exc:  # noqa: BLE001 - network or a damaged tile
            raise DiagramError(f"map tiles unavailable: {exc}") from exc
        out = []
        for feats in parts:
            for f in feats:
                cls = f["properties"].get("class")
                kind = {"taxiway": "taxiway", "apron": "apron", "gate": "gate", "helipad": "helipad"}.get(cls)
                if kind is None:  # runways are drawn from OurAirports; skip the aerodrome outline
                    continue
                geom = f["geometry"]["type"]
                if (kind == "taxiway" and geom != "LineString") or (kind == "apron" and geom != "Polygon") \
                        or (kind == "gate" and geom != "Point"):
                    continue
                ref = f["properties"].get("ref")
                f["properties"] = {"kind": kind, "ref": str(ref) if ref not in (None, "") else None,
                                   "name": None, "width": None}
                out.append(f)
        return out


# -------------------------------------------------------------------- store
class DiagramStore:
    """Diagrams that appear at once and fill in detail when OpenStreetMap's Overpass API allows.

    1. A full diagram from Overpass, cached for 30 days, if we have one.
    2. Otherwise a basic one from vector tiles (well under a second, cached too), while a
       background worker asks Overpass for the full one. Overpass is often overloaded, so
       that can take minutes, or fail and be retried later; the basic diagram stays meanwhile.
    """

    def __init__(self, cache_dir: Path, airports: AirportDB, fetch=_overpass, tiles: OpenFreeMapTiles | None = None,
                 background: bool = True):
        self.dir = cache_dir
        self.airports = airports
        self._fetch = fetch
        self.tiles = tiles or OpenFreeMapTiles()
        self._background = background
        self._lock = threading.Lock()  # one Overpass request at a time, to be a good citizen
        self._failed: dict[str, float] = {}
        self._queue: deque[str] = deque()
        self._queued: set[str] = set()
        self._wake = threading.Event()
        self._worker: threading.Thread | None = None

    def _box(self, a: Airport) -> tuple[float, float, float, float]:
        """(south, west, north, east) round the airport: its longest runway plus aprons."""
        radius_km = DEFAULT_RADIUS_KM
        for rw in a.runways:
            for la, lo in ((rw.le_lat, rw.le_lon), (rw.he_lat, rw.he_lon)):
                if la is not None and lo is not None:
                    radius_km = max(radius_km, haversine_nm(a.lat, a.lon, la, lo) * 1.852 + 1.5)
        radius_km = min(radius_km, MAX_RADIUS_KM)
        dlat = radius_km / 111.32
        dlon = radius_km / (111.32 * max(0.1, math.cos(math.radians(a.lat))))
        return a.lat - dlat, a.lon - dlon, a.lat + dlat, a.lon + dlon

    def _bbox(self, a: Airport) -> str:
        return "{:.5f},{:.5f},{:.5f},{:.5f}".format(*self._box(a))

    def _paths(self, a: Airport) -> tuple[Path, Path]:
        safe = "".join(ch for ch in a.ident if ch.isalnum()) or "airport"
        return self.dir / f"{safe}.geojson", self.dir / f"{safe}.basic.geojson"

    @staticmethod
    def _fresh(path: Path) -> bool:
        return path.exists() and time.time() - path.stat().st_mtime < CACHE_DAYS * 86400

    @staticmethod
    def _load(path: Path, detail: str) -> dict:
        gj = json.loads(path.read_text(encoding="utf-8"))
        gj["detail"] = detail
        return gj

    def _save(self, path: Path, gj: dict) -> None:
        self.dir.mkdir(parents=True, exist_ok=True)
        tmp = path.with_suffix(".part")
        tmp.write_text(json.dumps(gj, separators=(",", ":")), encoding="utf-8")
        tmp.replace(path)

    def get(self, code: str) -> dict:
        a = self.airports.get(code)
        if a is None:
            raise DiagramError("unknown airport")
        full, basic = self._paths(a)
        if self._fresh(full):
            return self._load(full, "full")
        self._queue_upgrade(a.ident)
        if self._fresh(basic):
            return self._load(basic, "basic")
        try:
            feats = self.tiles.features(*self._box(a))
        except DiagramError as exc:
            log.info("Tiles unavailable for %s: %s", a.ident, exc)
            if full.exists():
                return self._load(full, "full")  # out of date beats nothing
            if basic.exists():
                return self._load(basic, "basic")
            raise
        gj = {"type": "FeatureCollection", "features": feats, "airport": a.ident,
              "attribution": "© OpenMapTiles © OpenStreetMap contributors (ODbL), tiles by OpenFreeMap"}
        self._save(basic, gj)
        log.info("Basic airport diagram for %s from tiles: %d features", a.ident, len(feats))
        gj["detail"] = "basic"
        return gj

    # ---- background upgrade from Overpass
    def _queue_upgrade(self, ident: str) -> None:
        if ident in self._queued or time.time() - self._failed.get(ident, 0) < FAILURE_RETRY_S:
            return
        self._queued.add(ident)
        self._queue.append(ident)
        if self._background:
            if self._worker is None or not self._worker.is_alive():
                self._worker = threading.Thread(target=self._work, name="diagram-upgrades", daemon=True)
                self._worker.start()
            self._wake.set()

    def _work(self) -> None:
        while True:
            self._wake.wait(60)
            self._wake.clear()
            self.run_upgrades()

    def run_upgrades(self) -> None:
        """Fetch full diagrams for everything queued (the worker thread calls this)."""
        while self._queue:
            ident = self._queue.popleft()
            try:
                self._upgrade(ident)
            except Exception:  # noqa: BLE001 - a bug here must not kill the worker
                log.exception("Upgrading the %s diagram failed", ident)
            finally:
                self._queued.discard(ident)

    def _upgrade(self, ident: str) -> None:
        a = self.airports.get(ident)
        if a is None:
            return
        full, basic = self._paths(a)
        with self._lock:
            if self._fresh(full):
                return
            try:
                osm = self._fetch(QUERY.replace("{bbox}", self._bbox(a)))
            except DiagramError as exc:
                self._failed[ident] = time.time()
                log.info("Full %s diagram not available yet: %s", ident, exc)
                return
            gj = to_geojson(osm)
            if not gj["features"]:
                self._failed[ident] = time.time()
                return
            gj["airport"] = a.ident
            self._save(full, gj)
            basic.unlink(missing_ok=True)
            log.info("Full airport diagram for %s: %d features", a.ident, len(gj["features"]))
