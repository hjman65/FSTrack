"""Airports, runways and frequencies from the public-domain OurAirports dataset.

The CSVs (~17 MB together) are downloaded once into the data folder. If they
are missing and can't be downloaded, lookups return nothing and FSTrack logs
flights by coordinates only.
"""

from __future__ import annotations

import csv
import logging
import math
import re
import threading
import urllib.request
from dataclasses import dataclass, field
from pathlib import Path

from .models import haversine_nm

log = logging.getLogger(__name__)

BASE_URL = "https://davidmegginson.github.io/ourairports-data/"
FILES = ("airports.csv", "runways.csv", "airport-frequencies.csv")
TYPES = {"large_airport", "medium_airport", "small_airport", "seaplane_base", "heliport"}
TYPE_RANK = {"large_airport": 0, "medium_airport": 1, "small_airport": 2, "seaplane_base": 3, "heliport": 4}
MAX_BBOX_RUNWAYS = 1500
ICAO_RE = re.compile(r"[A-Z]{4}")


@dataclass(frozen=True)
class Runway:
    airport: str  # Airport.ident
    le: str
    he: str
    length_ft: float | None
    width_ft: float | None
    surface: str
    lighted: bool
    closed: bool
    le_lat: float | None = None
    le_lon: float | None = None
    he_lat: float | None = None
    he_lon: float | None = None
    le_hdg: float | None = None

    @property
    def has_coords(self) -> bool:
        return None not in (self.le_lat, self.le_lon, self.he_lat, self.he_lon)

    def to_dict(self) -> dict:
        return {
            "airport": self.airport, "le": self.le, "he": self.he, "length_ft": self.length_ft,
            "width_ft": self.width_ft, "surface": self.surface, "lighted": self.lighted, "closed": self.closed,
            "le_lat": self.le_lat, "le_lon": self.le_lon, "he_lat": self.he_lat, "he_lon": self.he_lon,
            "le_hdg": self.le_hdg,
        }


@dataclass(frozen=True)
class Airport:
    ident: str  # ICAO code when there is one
    name: str
    type: str
    lat: float
    lon: float
    elev_ft: float | None = None
    key: str = ""  # OurAirports' own ident, used by runways/frequencies
    municipality: str = ""
    country: str = ""
    runways: list = field(default_factory=list, compare=False, hash=False)
    freqs: list = field(default_factory=list, compare=False, hash=False)

    def to_dict(self, full: bool = False) -> dict:
        d = {"ident": self.ident, "name": self.name, "type": self.type, "lat": self.lat, "lon": self.lon,
             "elev_ft": self.elev_ft, "municipality": self.municipality, "country": self.country}
        if full:
            d["runways"] = [r.to_dict() for r in self.runways]
            d["freqs"] = self.freqs
        return d


def _num(v: str | None) -> float | None:
    try:
        return float(v) if v not in (None, "") else None
    except ValueError:
        return None


class AirportDB:
    def __init__(self, path: Path):
        """path: the airports.csv location; the other files live next to it."""
        self.dir = path.parent
        self._grid: dict[tuple[int, int], list[Airport]] = {}
        self._rwy_grid: dict[tuple[int, int], list[Runway]] = {}
        self._by_code: dict[str, Airport] = {}
        self.ready = threading.Event()

    def load_async(self) -> None:
        threading.Thread(target=self._load, name="airports", daemon=True).start()

    @staticmethod
    def _cell(lat: float, lon: float) -> tuple[int, int]:
        return math.floor(lat), math.floor(lon)

    def load_rows(self, airports, runways=(), freqs=()) -> None:
        grid: dict[tuple[int, int], list[Airport]] = {}
        by_key: dict[str, Airport] = {}
        by_code: dict[str, Airport] = {}
        for r in airports:
            if r.get("type") not in TYPES:
                continue
            try:
                a = Airport(
                    ident=r.get("icao_code") or r.get("gps_code") or r["ident"],
                    name=r.get("name", ""),
                    type=r["type"],
                    lat=float(r["latitude_deg"]),
                    lon=float(r["longitude_deg"]),
                    elev_ft=_num(r.get("elevation_ft")),
                    key=r["ident"],
                    municipality=r.get("municipality") or "",
                    country=r.get("iso_country") or "",
                    runways=[],
                    freqs=[],
                )
            except (KeyError, ValueError):
                continue
            grid.setdefault(self._cell(a.lat, a.lon), []).append(a)
            by_key[a.key] = a
            for code in (r.get("iata_code"), r.get("gps_code"), r["ident"], a.ident):
                if code:
                    by_code.setdefault(code.upper(), a)
            by_code[a.ident.upper()] = a  # the primary ident always wins

        rwy_grid: dict[tuple[int, int], list[Runway]] = {}
        for r in runways:
            a = by_key.get(r.get("airport_ident", ""))
            if a is None:
                continue
            rw = Runway(
                airport=a.ident, le=r.get("le_ident") or "", he=r.get("he_ident") or "",
                length_ft=_num(r.get("length_ft")), width_ft=_num(r.get("width_ft")),
                surface=r.get("surface") or "", lighted=r.get("lighted") == "1", closed=r.get("closed") == "1",
                le_lat=_num(r.get("le_latitude_deg")), le_lon=_num(r.get("le_longitude_deg")),
                he_lat=_num(r.get("he_latitude_deg")), he_lon=_num(r.get("he_longitude_deg")),
                le_hdg=_num(r.get("le_heading_degT")),
            )
            if rw.closed:
                continue
            a.runways.append(rw)
            if rw.has_coords:
                rwy_grid.setdefault(self._cell(rw.le_lat, rw.le_lon), []).append(rw)

        for r in freqs:
            a = by_key.get(r.get("airport_ident", ""))
            mhz = _num(r.get("frequency_mhz"))
            if a is not None and mhz:
                a.freqs.append({"type": r.get("type") or "", "description": r.get("description") or "",
                                "mhz": round(mhz, 3)})
        for a in by_key.values():
            a.runways.sort(key=lambda rw: -(rw.length_ft or 0))

        self._grid, self._rwy_grid, self._by_code = grid, rwy_grid, by_code
        self.ready.set()

    def _ensure(self, name: str) -> Path:
        path = self.dir / name
        if not path.exists():
            log.info("Downloading %s from OurAirports...", name)
            self.dir.mkdir(parents=True, exist_ok=True)
            tmp = path.with_suffix(".part")
            urllib.request.urlretrieve(BASE_URL + name, tmp)  # noqa: S310 - fixed https URL
            tmp.replace(path)
        return path

    def _load(self) -> None:
        try:
            paths = [self._ensure(n) for n in FILES]
        except Exception as exc:  # noqa: BLE001
            log.warning("Airport data unavailable, flights will log coordinates only: %s", exc)
            # Fall back to whatever did download (airports alone still names flights).
            paths = [self.dir / n if (self.dir / n).exists() else None for n in FILES]
            if paths[0] is None:
                return
        try:
            files = [p.open(encoding="utf-8", newline="") if p else None for p in paths]
            try:
                self.load_rows(*(csv.DictReader(f) if f else () for f in files))
            finally:
                for f in files:
                    if f:
                        f.close()
            log.info("Airport database loaded (%d airports)", len(self._by_code))
        except Exception as exc:  # noqa: BLE001
            log.warning("Couldn't read airport data: %s", exc)

    # ----------------------------------------------------------------- lookups
    def get(self, code: str) -> Airport | None:
        return self._by_code.get(code.strip().upper())

    def icao_codes(self) -> list[list]:
        """Every airport in the world with an ICAO code, for the map: [code, lat, lon, size] with size
        0 (large) to 3 (seaplane base), the biggest first."""
        found = []
        for cell in list(self._grid.values()):
            for a in cell:
                if a.type != "heliport" and ICAO_RE.fullmatch(a.ident):
                    longest = max((r.length_ft or 0 for r in a.runways), default=0)
                    found.append((TYPE_RANK[a.type], -longest, a.ident, a))
        found.sort(key=lambda x: x[:3])
        return [[a.ident, round(a.lat, 4), round(a.lon, 4), rank] for rank, _, _, a in found]

    def nearest(self, lat: float, lon: float, max_nm: float = 4.0) -> Airport | None:
        """Closest airport within max_nm, preferring bigger airports on near-ties."""
        if not self._grid:
            return None
        best: tuple[float, Airport] | None = None
        cy, cx = self._cell(lat, lon)
        for dy in (-1, 0, 1):
            for dx in (-1, 0, 1):
                for a in self._grid.get((cy + dy, (cx + dx + 180) % 360 - 180), ()):
                    d = haversine_nm(lat, lon, a.lat, a.lon)
                    if d > max_nm:
                        continue
                    # A big airport's reference point can sit 1-2 NM from the gate;
                    # bias toward it over a heliport that happens to be closer.
                    score = d + 0.5 * TYPE_RANK[a.type]
                    if best is None or score < best[0]:
                        best = (score, a)
        return best[1] if best else None

    def runways_in(self, south: float, west: float, north: float, east: float) -> list[Runway]:
        """Runways with a threshold inside the box (capped, for drawing on the map)."""
        out: list[Runway] = []
        if east < west:  # box crosses the antimeridian
            return self.runways_in(south, west, north, 180) + self.runways_in(south, -180, north, east)
        for cy in range(math.floor(south), math.floor(north) + 1):
            for cx in range(math.floor(west), math.floor(east) + 1):
                for rw in self._rwy_grid.get((cy, cx), ()):
                    if south <= rw.le_lat <= north and west <= rw.le_lon <= east:
                        out.append(rw)
                        if len(out) >= MAX_BBOX_RUNWAYS:
                            return out
        return out

    def airports_in(self, south: float, west: float, north: float, east: float, limit: int = 4,
                    types: tuple[str, ...] = ("large_airport", "medium_airport", "small_airport")) -> list[Airport]:
        """Airports in the box that have runways, biggest and most central first."""
        if east < west:
            east += 360
        clat, clon = (south + north) / 2, (west + east) / 2
        found = []
        for cy in range(math.floor(south), math.floor(north) + 1):
            for cx in range(math.floor(west), math.floor(east) + 1):
                for a in self._grid.get((cy, (cx + 180) % 360 - 180), ()):
                    lon = a.lon if a.lon >= west else a.lon + 360
                    if a.type in types and a.runways and south <= a.lat <= north and west <= lon <= east:
                        found.append((TYPE_RANK[a.type], haversine_nm(clat, clon, a.lat, a.lon), a))
        found.sort(key=lambda x: (x[0], x[1]))
        return [a for _, _, a in found[:limit]]
