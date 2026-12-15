"""Online VATSIM ATC drawn as airspace: who is controlling where, on which frequency.

Controllers come from the VATSIM data feed (vatsim.py). Where they control comes from two
community datasets that VATSIM hosts, both CC BY-SA 4.0 and credited on the map:

- VATSpy data project (https://github.com/vatsimnetwork/vatspy-data-project):
  FIR/sector boundaries, the callsign prefix of each FIR and UIR, and airports.
- SimAware TRACON project (https://github.com/vatsimnetwork/simaware-tracon-project):
  approach/departure (TRACON) boundaries by callsign prefix.

The files are downloaded on first use, cached in the data folder and refreshed weekly. The
matching follows the conventions those projects use:

- CTR/FSS "EGTT_N_CTR": try "EGTT_N", then "EGTT", as a FIR callsign prefix or ICAO;
  failing that as a UIR, which stands for a list of FIRs.
- APP/DEP "SEA_APP": the TRACON whose prefix the callsign starts with (longest prefix wins,
  and a TRACON with a matching suffix beats one without). No TRACON: a circle round the
  airport.
- DEL/GND/TWR/ATIS "KSEA_TWR" or "SEA_TWR": the airport, by ICAO code or IATA/FAA code.
"""

from __future__ import annotations

import json
import logging
import threading
import time
import urllib.request
from pathlib import Path

from . import __version__
from .vatsim import Vatsim, VatsimError

log = logging.getLogger(__name__)

GITHUB = "https://github.com/vatsimnetwork"
SOURCES = {
    "VATSpy.dat": f"{GITHUB}/vatspy-data-project/releases/latest/download/VATSpy.dat",
    "Boundaries.geojson": f"{GITHUB}/vatspy-data-project/releases/latest/download/Boundaries.geojson",
    "TRACONBoundaries.geojson": f"{GITHUB}/simaware-tracon-project/releases/latest/download/TRACONBoundaries.geojson",
}
DATA_MAX_AGE_S = 7 * 86400
RETRY_AFTER_FAILURE_S = 600
APP_CIRCLE_NM = 30.0


def _download(url: str, timeout: float = 60.0) -> bytes:
    req = urllib.request.Request(url, headers={"User-Agent": f"FSTrack/{__version__}"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:  # noqa: S310 - fixed https URLs
            return r.read()
    except Exception as exc:  # noqa: BLE001
        raise VatsimError(f"couldn't download VATSIM airspace data: {exc}") from exc


def _round(coords, nd: int = 4):
    """Round nested coordinates: about 10 m, plenty for a map, and much smaller to send."""
    if isinstance(coords, (int, float)):
        return round(coords, nd)
    return [_round(c, nd) for c in coords]


def _features(geojson: dict) -> list[dict]:
    """All features, flattening any FeatureCollection nested inside the collection."""
    out = []
    for f in geojson.get("features") or []:
        if f.get("type") == "FeatureCollection":
            out += _features(f)
        elif f.get("geometry") and f.get("properties"):
            out.append(f)
    return out


def parse_vatspy(text: str) -> dict:
    """VATSpy.dat sections: airports, FIRs (callsign prefix -> boundary) and UIRs."""
    sections: dict[str, list[list[str]]] = {}
    current = None
    for raw in text.splitlines():
        line = raw.strip()
        if not line or line.startswith(";"):
            continue
        if line.startswith("[") and line.endswith("]"):
            current = sections.setdefault(line[1:-1], [])
        elif current is not None:
            current.append(line.split("|"))

    airports_icao: dict[str, dict] = {}
    airports_code: dict[str, dict] = {}
    for row in sections.get("Airports", []):
        if len(row) < 7:
            continue
        try:
            ap = {"icao": row[0], "name": row[1], "lat": float(row[2]), "lon": float(row[3])}
        except ValueError:
            continue
        pseudo = row[6] == "1"
        if not pseudo or row[0] not in airports_icao:
            airports_icao[row[0]] = ap
        if row[4] and (not pseudo or row[4] not in airports_code):
            airports_code[row[4]] = ap

    fir_by_prefix: dict[str, tuple[str, str]] = {}  # callsign prefix or ICAO -> (boundary id, name)
    fir_by_icao: dict[str, tuple[str, str]] = {}
    for row in sections.get("FIRs", []):
        if len(row) < 4:
            continue
        icao, name, prefix, boundary = row[0], row[1], row[2], row[3] or row[0]
        if prefix:
            fir_by_prefix.setdefault(prefix, (boundary, name))
        if icao == boundary or icao not in fir_by_icao:
            fir_by_icao[icao] = (boundary, name)

    uirs = {row[0]: (row[1], [f for f in row[2].split(",") if f]) for row in sections.get("UIRs", []) if len(row) >= 3}
    return {"airports_icao": airports_icao, "airports_code": airports_code,
            "fir_by_prefix": fir_by_prefix, "fir_by_icao": fir_by_icao, "uirs": uirs}


class AirspaceData:
    """The three source files: downloaded, cached on disk, parsed once per refresh."""

    def __init__(self, cache_dir: Path | None, download=_download, clock=time.time):
        self.dir = cache_dir
        self._download = download
        self._clock = clock
        self._lock = threading.Lock()
        self._parsed: dict | None = None
        self._loaded_at = float("-inf")
        self._failed_at = float("-inf")

    def _read(self, name: str, fresh: bool) -> bytes:
        path = self.dir / name if self.dir else None
        if path and path.exists() and (not fresh or self._clock() - path.stat().st_mtime < DATA_MAX_AGE_S):
            return path.read_bytes()
        try:
            body = self._download(SOURCES[name])
        except VatsimError:
            if path and path.exists():
                return path.read_bytes()  # out of date, but better than nothing
            raise
        if path:
            path.parent.mkdir(parents=True, exist_ok=True)
            tmp = path.with_suffix(".tmp")
            tmp.write_bytes(body)
            tmp.replace(path)
        return body

    def get(self) -> dict:
        with self._lock:
            now = self._clock()
            if self._parsed and now - self._loaded_at < DATA_MAX_AGE_S:
                return self._parsed
            if not self._parsed and now - self._failed_at < RETRY_AFTER_FAILURE_S:
                raise VatsimError("VATSIM airspace data is unavailable right now")
            try:
                vatspy = parse_vatspy(self._read("VATSpy.dat", fresh=True).decode("utf-8", "replace"))
                firs: dict[str, list[dict]] = {}
                for f in _features(json.loads(self._read("Boundaries.geojson", fresh=True))):
                    firs.setdefault(f["properties"].get("id"), []).append(f)
                tracons = _features(json.loads(self._read("TRACONBoundaries.geojson", fresh=True)))
            except (VatsimError, ValueError, OSError) as exc:
                self._failed_at = now
                if self._parsed:
                    log.info("Keeping the previous VATSIM airspace data: %s", exc)
                    self._loaded_at = now
                    return self._parsed
                raise VatsimError(str(exc)) from exc
            self._parsed = {**vatspy, "fir_shapes": firs, "tracons": tracons}
            self._loaded_at = now
            log.info("VATSIM airspace data loaded: %d FIR shapes, %d TRACONs", len(firs), len(tracons))
            return self._parsed


def _prefixes(callsign: str) -> list[str]:
    """"EGTT_N_CTR" -> ["EGTT_N", "EGTT"]: the callsign without its suffix, longest first."""
    parts = callsign.upper().split("_")[:-1]
    return ["_".join(parts[:n]) for n in range(len(parts), 0, -1)]


def _airport(data: dict, callsign: str) -> dict | None:
    code = callsign.upper().split("_")[0]
    return data["airports_icao"].get(code) or data["airports_code"].get(code)


def _tracon(data: dict, callsign: str) -> dict | None:
    cs = callsign.upper()
    suffix = cs.rsplit("_", 1)[-1]
    best, best_score = None, (-1, -1)
    for f in data["tracons"]:
        props = f["properties"]
        if props.get("suffix") and props["suffix"].upper() != suffix:
            continue
        for p in props.get("prefix") or []:
            if cs.startswith(p.upper() + "_"):
                score = (len(p), 1 if props.get("suffix") else 0)
                if score > best_score:
                    best, best_score = f, score
    return best


def _fir_shapes(data: dict, callsign: str) -> tuple[str, list[dict]] | None:
    """(name, boundary features) for a CTR/FSS callsign."""
    for prefix in _prefixes(callsign):
        hit = data["fir_by_prefix"].get(prefix) or data["fir_by_icao"].get(prefix)
        if hit and hit[0] in data["fir_shapes"]:
            return hit[1], data["fir_shapes"][hit[0]]
        if prefix in data["uirs"]:
            name, firs = data["uirs"][prefix]
            shapes = [f for icao in firs for f in data["fir_shapes"].get((data["fir_by_icao"].get(icao) or (icao,))[0], [])]
            if shapes:
                return name, shapes
    return None


def _feature(f: dict, kind: str, name: str, controllers: list[dict]) -> dict:
    props = f["properties"]
    label = None
    if props.get("label_lat") not in (None, "") and props.get("label_lon") not in (None, ""):
        label = [float(props["label_lat"]), float(props["label_lon"])]
    return {"type": "Feature", "geometry": {"type": f["geometry"]["type"], "coordinates": _round(f["geometry"]["coordinates"])},
            "properties": {"kind": kind, "id": props.get("id"), "name": name, "label": label, "controllers": controllers}}


def _inside(geometry: dict, lat: float, lon: float) -> bool:
    """Whether a GeoJSON polygon contains a point (its holes left out)."""
    polygons = geometry["coordinates"] if geometry["type"] == "MultiPolygon" else [geometry["coordinates"]]

    def in_ring(ring: list, x: float) -> bool:
        odd = False
        for (x1, y1, *_), (x2, y2, *_) in zip(ring, ring[1:] + ring[:1]):
            if (y1 > lat) != (y2 > lat) and x < (x2 - x1) * (lat - y1) / (y2 - y1) + x1:
                odd = not odd
        return odd

    # An area over the date line can be written with longitudes past 180.
    return any(in_ring(p[0], x) and not any(in_ring(hole, x) for hole in p[1:])
               for p in polygons if p for x in (lon, lon + 360, lon - 360))


def build_atc_map(data: dict, controllers: list[dict]) -> dict:
    """Group online controllers by the airspace or airport they work."""
    areas: dict[tuple, dict] = {}  # (kind, key) -> {"shapes", "name", "controllers"}
    circles: dict[str, dict] = {}
    airports: dict[str, dict] = {}
    unplaced = []
    for c in controllers:
        fac, cs = c["facility"], c["callsign"]
        if fac in ("CTR", "FSS"):
            hit = _fir_shapes(data, cs)
            if hit:
                name, shapes = hit
                key = ("fir", tuple(id(s) for s in shapes))
                areas.setdefault(key, {"kind": "fir", "shapes": shapes, "name": name, "controllers": []})["controllers"].append(c)
                continue
        elif fac == "APP":
            f = _tracon(data, cs)
            if f:
                key = ("tracon", id(f))
                areas.setdefault(key, {"kind": "tracon", "shapes": [f], "name": f["properties"].get("name") or "",
                                       "controllers": []})["controllers"].append(c)
                continue
            ap = _airport(data, cs)
            if ap:
                circles.setdefault(ap["icao"], {**ap, "radius_nm": APP_CIRCLE_NM, "controllers": []})["controllers"].append(c)
                continue
        else:  # DEL, GND, TWR, ATIS
            ap = _airport(data, cs)
            if ap:
                airports.setdefault(ap["icao"], {**ap, "controllers": []})["controllers"].append(c)
                continue
        unplaced.append(c)

    order = {"FSS": 0, "CTR": 1, "APP": 2, "TWR": 3, "GND": 4, "DEL": 5, "ATIS": 6}
    for group in [*areas.values(), *circles.values(), *airports.values()]:
        group["controllers"].sort(key=lambda c: (order.get(c["facility"], 9), c["callsign"]))
    features = [_feature(s, a["kind"], a["name"], a["controllers"]) for a in areas.values() for s in a["shapes"]]
    return {
        "areas": {"type": "FeatureCollection", "features": features},
        "circles": list(circles.values()),
        "airports": list(airports.values()),
        "unplaced": sorted(c["callsign"] for c in unplaced),
    }


class VatsimATC:
    """The online-ATC map, rebuilt whenever the VATSIM feed has new data."""

    def __init__(self, vatsim: Vatsim, data: AirspaceData):
        self.vatsim = vatsim
        self.data = data
        self._lock = threading.Lock()
        self._cache: tuple[str | None, dict] | None = None

    def airport(self, code: str, pos: tuple[float, float] | None = None) -> dict:
        """Who is online for one airport: its own positions, then the approach and center (or flight
        service) controllers whose airspace it's in, and its ATIS stations apart."""
        code = code.strip().upper()
        now = self.current()
        if pos is None:
            ap = self.data.get()["airports_icao"].get(code)
            pos = (ap["lat"], ap["lon"]) if ap else None
        groups = [a["controllers"] for a in now["airports"] + now["circles"] if a["icao"] == code]
        if pos:
            groups += [f["properties"]["controllers"] for f in now["areas"]["features"] if _inside(f["geometry"], *pos)]
        found = {c["callsign"]: c for group in groups for c in group}
        order = {"DEL": 0, "GND": 1, "TWR": 2, "APP": 3, "CTR": 4, "FSS": 5}
        stations = sorted((c for c in found.values() if c["facility"] != "ATIS"),
                          key=lambda c: (order.get(c["facility"], 9), c["callsign"]))
        atis = sorted((c for c in found.values() if c["facility"] == "ATIS"), key=lambda c: c["callsign"])
        return {"code": code, "updated": now["updated"], "controllers": stations, "atis": atis}

    def current(self) -> dict:
        updated, controllers = self.vatsim.atc()
        data = self.data.get()
        with self._lock:
            if self._cache and self._cache[0] == updated and updated is not None:
                return self._cache[1]
            result = {"updated": updated, **build_atc_map(data, controllers)}
            self._cache = (updated, result)
            return result
