"""Nearest-airport lookup using the public-domain OurAirports dataset.

The CSV (~12 MB) is downloaded once into the data folder. If it is missing and
cannot be downloaded, lookups simply return None and flights are logged by
coordinates only.
"""

from __future__ import annotations

import csv
import logging
import math
import threading
import urllib.request
from dataclasses import dataclass
from pathlib import Path

from .models import haversine_nm

log = logging.getLogger(__name__)

URL = "https://davidmegginson.github.io/ourairports-data/airports.csv"
TYPES = {"large_airport", "medium_airport", "small_airport", "seaplane_base", "heliport"}
TYPE_RANK = {"large_airport": 0, "medium_airport": 1, "small_airport": 2, "seaplane_base": 3, "heliport": 4}


@dataclass(frozen=True)
class Airport:
    ident: str
    name: str
    type: str
    lat: float
    lon: float

    def to_dict(self) -> dict:
        return {"ident": self.ident, "name": self.name, "lat": self.lat, "lon": self.lon}


class AirportDB:
    def __init__(self, path: Path):
        self.path = path
        self._grid: dict[tuple[int, int], list[Airport]] = {}
        self.ready = threading.Event()

    def load_async(self) -> None:
        threading.Thread(target=self._load, name="airports", daemon=True).start()

    def load_rows(self, rows) -> None:
        grid: dict[tuple[int, int], list[Airport]] = {}
        for r in rows:
            if r.get("type") not in TYPES:
                continue
            try:
                a = Airport(
                    ident=r.get("icao_code") or r.get("gps_code") or r["ident"],
                    name=r.get("name", ""),
                    type=r["type"],
                    lat=float(r["latitude_deg"]),
                    lon=float(r["longitude_deg"]),
                )
            except (KeyError, ValueError):
                continue
            grid.setdefault((math.floor(a.lat), math.floor(a.lon)), []).append(a)
        self._grid = grid
        self.ready.set()

    def _load(self) -> None:
        try:
            if not self.path.exists():
                log.info("Downloading airport database from OurAirports...")
                self.path.parent.mkdir(parents=True, exist_ok=True)
                tmp = self.path.with_suffix(".part")
                urllib.request.urlretrieve(URL, tmp)
                tmp.replace(self.path)
            with self.path.open(encoding="utf-8", newline="") as f:
                self.load_rows(csv.DictReader(f))
            log.info("Airport database loaded (%d cells)", len(self._grid))
        except Exception as exc:  # noqa: BLE001
            log.warning("Airport database unavailable, flights will log coordinates only: %s", exc)

    def nearest(self, lat: float, lon: float, max_nm: float = 4.0) -> Airport | None:
        """Closest airport within max_nm, preferring bigger airports on near-ties."""
        if not self._grid:
            return None
        best: tuple[float, Airport] | None = None
        cy, cx = math.floor(lat), math.floor(lon)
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
