"""Waypoints and airways, to draw other pilots' filed routes ("DCT BTG J1 OED ...") on the map.

Where they come from:
- X-Plane's own navigation data, if X-Plane 11 or 12 is installed on this PC (found through the
  x-plane_install_NN.txt file X-Plane keeps): every waypoint, VOR, NDB and airway. Its Custom Data
  folder (where navigation data updates go) is preferred over the data it shipped with.
- Otherwise, as on the phone without a PC: the FAA's waypoints, navaids and airways for the US (see
  faa.py), and the public-domain OurAirports navaids (VORs and NDBs only) for the rest of the world.
  Both are downloaded into the data folder next to the airports.

Either way, coordinates written in the route itself (31N030W, 5530N) and airports are understood.
Whatever can't be placed is left out: the route is then drawn straight between the points that
could be. Nothing is loaded until VATSIM pilots are shown.
"""

from __future__ import annotations

import csv
import logging
import os
import re
import threading
import urllib.request
from collections import OrderedDict, deque
from pathlib import Path

from . import faa
from .models import haversine_nm

log = logging.getLogger(__name__)

NAVAIDS_URL = "https://davidmegginson.github.io/ourairports-data/navaids.csv"
NAV_TYPES = {"2", "3"}  # earth_nav.dat rows: 2 = NDB, 3 = VOR (DMEs and ILS parts aren't route points)
SKIP = {"DCT", "IFR", "VFR", "SID", "STAR", "RNAV", "GPS", "DIRECT", "T", "OCEANIC"}
SPEED_LEVEL = re.compile(r"^[NKM]\d{3,4}([FASM]\d{3,4}|VFR)$")
AIRWAY = re.compile(r"^[A-Z]{1,2}\d{1,4}[A-Z]?$")
PROCEDURE = re.compile(r"^([A-Z]{2,5})\d[A-Z]?$")  # a SID or STAR named after its fix: HAWKZ7, BANGR9
COORD_FULL = re.compile(r"^(\d{2})(\d{2})?([NS])(\d{3})(\d{2})?([EW])$")  # 31N030W, 5530N02000W
COORD_ARINC = re.compile(r"^(\d{2})(\d{2})([NESW])$|^(\d{2})([NESW])(\d{2})$")  # 5530N = 55N 030W, 55N30 = 55N 130W
ARINC_QUADRANT = {"N": (1, -1), "E": (1, 1), "S": (-1, 1), "W": (-1, -1)}
MAX_ROUTES = 300  # resolved routes kept, by route text


def parse_coord(tok: str) -> tuple[float, float] | None:
    """A position written in a route, or None."""
    m = COORD_FULL.match(tok)
    if m:
        lat = int(m[1]) + int(m[2] or 0) / 60
        lon = int(m[4]) + int(m[5] or 0) / 60
        lat, lon = (lat if m[3] == "N" else -lat), (lon if m[6] == "E" else -lon)
        return (lat, lon) if abs(lat) <= 90 and abs(lon) <= 180 else None
    m = COORD_ARINC.match(tok)
    if m:
        if m[1]:  # 5530N: 55°, 030°
            lat, lon, q = int(m[1]), int(m[2]), m[3]
        else:  # 55N30: 55°, 130°
            lat, lon, q = int(m[4]), 100 + int(m[6]), m[5]
        sy, sx = ARINC_QUADRANT[q]
        return (sy * lat, sx * lon) if lat <= 90 and lon <= 180 else None
    return None


def xplane_nav_dirs() -> list[Path]:
    """Folders with X-Plane navigation data on this PC, best first: each install's Custom Data,
    then the data it came with."""
    roots: list[Path] = []
    env = os.environ.get("FSTRACK_XPLANE_DIR")
    if env:
        roots.append(Path(env))
    homes = [os.environ.get("LOCALAPPDATA"), Path.home() / "Library" / "Preferences", Path.home() / ".x-plane"]
    for home in filter(None, homes):
        for version in ("12", "11"):
            try:
                text = (Path(home) / f"x-plane_install_{version}.txt").read_text(encoding="utf-8", errors="replace")
            except OSError:
                continue
            roots += [Path(line.strip()) for line in text.splitlines() if line.strip()]
    dirs = []
    for root in roots:
        for sub in ("Custom Data", "Resources/default data"):
            d = root / sub
            if (d / "earth_fix.dat").is_file() and d not in dirs:
                dirs.append(d)
    return dirs


class NavData:
    def __init__(self, data_dir: Path | None, nav_dirs: list[Path] | None = None, download: bool = True):
        self.data_dir = data_dir
        self._nav_dirs = nav_dirs  # None: look for X-Plane when first needed
        self._download = download
        self._lock = threading.Lock()
        self._loaded = self._started = False
        self.source = ""
        self.pos: dict[tuple[str, str], tuple[float, float]] = {}  # (ident, region) -> position
        self.by_ident: dict[str, list[tuple[str, str]]] = {}
        self.airways: dict[str, dict[tuple[str, str], set[tuple[str, str]]]] = {}
        self._all_airways = False  # True when airways worldwide are known, not just some
        self._routes: OrderedDict[tuple, dict] = OrderedDict()

    # ------------------------------------------------------------------ loading
    def _add(self, ident: str, region: str, lat: float, lon: float) -> None:
        key = (ident, region)
        if key not in self.pos:
            self.pos[key] = (lat, lon)
            self.by_ident.setdefault(ident, []).append(key)

    def load_async(self) -> None:
        """Start loading in the background, so the first route clicked doesn't wait for a download."""
        if not self._started:
            self._started = True
            threading.Thread(target=self.load, name="navdata", daemon=True).start()

    def load(self) -> None:
        with self._lock:
            if self._loaded:
                return
            self._loaded = True
            dirs = xplane_nav_dirs() if self._nav_dirs is None else self._nav_dirs
            try:
                if dirs:
                    self._load_xplane(dirs)
                else:
                    self._load_faa()
                    self._load_navaids()
            except Exception as exc:  # noqa: BLE001 - routes are drawn straight without it
                log.warning("Couldn't load navigation data: %s", exc)
            log.info("Navigation data: %d points, %d airways (%s)", len(self.pos), len(self.airways), self.source or "none")

    @staticmethod
    def _pick(dirs: list[Path], name: str) -> Path | None:
        return next((d / name for d in dirs if (d / name).is_file()), None)

    def _load_xplane(self, dirs: list[Path]) -> None:
        fix, nav, awy = (self._pick(dirs, n) for n in ("earth_fix.dat", "earth_nav.dat", "earth_awy.dat"))
        if fix:
            for parts in _rows(fix):
                try:
                    self._add(parts[2], parts[4] if len(parts) > 4 else "", float(parts[0]), float(parts[1]))
                except (ValueError, IndexError):
                    continue
        if nav:
            version = _version(nav)
            for parts in _rows(nav):
                if parts[0] in NAV_TYPES and len(parts) >= 8:
                    region = parts[9] if version >= 1150 and len(parts) > 9 else ""
                    try:
                        self._add(parts[7], region, float(parts[1]), float(parts[2]))
                    except ValueError:
                        continue
        if awy:
            for parts in _rows(awy, numeric=False):
                if len(parts) < 11:
                    continue
                a, b = (parts[0], parts[1]), (parts[3], parts[4])
                for name in parts[10].split("-"):
                    graph = self.airways.setdefault(name, {})
                    graph.setdefault(a, set()).add(b)
                    graph.setdefault(b, set()).add(a)
            self._all_airways = True
        self.source = f"X-Plane ({fix.parent})" if fix else ""

    def _load_faa(self) -> None:
        data = faa.load(self.data_dir, self._download) if self.data_dir is not None else None
        if not data:
            return
        for ident, lat, lon in data["points"]:
            self._add(ident, _place(lat, lon), lat, lon)
        for name, idents in data["airways"]:
            # Airways list their points by name only. A name used twice means the one nearest the
            # point before; the first is placed from the first name there's only one of.
            at = next((self.pos[k[0]] for k in (self.by_ident.get(i, ()) for i in idents) if len(k) == 1), None)
            last = None
            for ident in idents:
                keys = self.by_ident.get(ident)
                if not keys or at is None:
                    last = None
                    continue
                key = min(keys, key=lambda k: _dist(at, self.pos[k]))
                at = self.pos[key]
                if last:
                    graph = self.airways.setdefault(name, {})
                    graph.setdefault(last, set()).add(key)
                    graph.setdefault(key, set()).add(last)
                last = key
        self.source = f"FAA {data['cycle']}"

    def _load_navaids(self) -> None:
        if self.data_dir is None:
            return
        path = self.data_dir / "navaids.csv"
        if not path.exists():
            if not self._download:
                return
            log.info("Downloading navaids.csv from OurAirports...")
            self.data_dir.mkdir(parents=True, exist_ok=True)
            tmp = path.with_suffix(".part")
            urllib.request.urlretrieve(NAVAIDS_URL, tmp)  # noqa: S310 - fixed https URL
            tmp.replace(path)
        with path.open(encoding="utf-8", newline="") as f:
            for r in csv.DictReader(f):
                try:
                    ident, lat, lon = r["ident"].strip().upper(), float(r["latitude_deg"]), float(r["longitude_deg"])
                except (KeyError, ValueError):
                    continue
                if all(_dist(self.pos[k], (lat, lon)) > 5 for k in self.by_ident.get(ident, ())):  # not the FAA's again
                    self._add(ident, _place(lat, lon), lat, lon)
        self.source = " + ".join(filter(None, (self.source, "OurAirports navaids")))

    # ---------------------------------------------------------------- routes
    def route(self, route: str, dep: dict | None, arr: dict | None) -> dict:
        """The points of a filed route, from the departure airport to the arrival airport (each
        a dict with ident, lat, lon). `dep` and `arr` are airports ({ident, lat, lon}) or None.
        Also lists the parts of the route that couldn't be placed."""
        key = (route, dep and dep["ident"], arr and arr["ident"])
        with self._lock:
            if key in self._routes:
                self._routes.move_to_end(key)
                return self._routes[key]
        self.load()
        out = self._resolve(route, dep, arr)
        with self._lock:
            self._routes[key] = out
            while len(self._routes) > MAX_ROUTES:
                self._routes.popitem(last=False)
        return out

    def _resolve(self, route: str, dep: dict | None, arr: dict | None) -> dict:
        points: list[dict] = []
        unplaced: list[str] = []

        def add(ident: str, lat: float, lon: float, key=None, via: str | None = None) -> None:
            if points and abs(points[-1]["lat"] - lat) < 1e-6 and abs(points[-1]["lon"] - lon) < 1e-6:
                return
            points.append({"ident": ident, "lat": lat, "lon": lon, "key": key, "via": via})

        if dep:
            add(dep["ident"], dep["lat"], dep["lon"])
        airway: str | None = None
        tokens = [t.split("/")[0] for t in route.upper().replace(",", " ").replace(".", " ").split()]
        for i, tok in enumerate(tokens):
            if not tok or tok in SKIP or SPEED_LEVEL.match(tok) or (i == 0 and dep and tok == dep["ident"]):
                continue
            if arr and tok == arr["ident"] and i == len(tokens) - 1:
                continue
            c = parse_coord(tok)
            if c:
                add(tok, c[0], c[1], via=airway)
                airway = None
                continue
            if tok in self.airways and points and points[-1]["key"] in self.airways[tok]:
                airway = tok  # flown from the last point to the next one along this airway
                continue
            if AIRWAY.match(tok) and (tok in self.airways or not self._all_airways):
                airway = None  # an airway that can't be followed, not the beacon that shares its name (A1)
                continue
            keys = self.by_ident.get(tok)
            if not keys and PROCEDURE.match(tok) and i in (0, len(tokens) - 1):
                keys = self.by_ident.get(PROCEDURE.match(tok)[1])  # SID or STAR: its fix
            if not keys:
                if not AIRWAY.match(tok) and not PROCEDURE.match(tok):
                    unplaced.append(tok)
                airway = None
                continue
            ref = points[-1] if points else arr
            if airway:  # prefer the one on the airway
                on = [k for k in keys if k in self.airways[airway]]
                keys = on or keys
            key = min(keys, key=lambda k: _dist(ref, self.pos[k])) if ref else keys[0]
            lat, lon = self.pos[key]
            if ref and points and _dist(ref, (lat, lon)) > _sane_leg(points[-1], arr):
                unplaced.append(tok)  # the only one by that name is far off: a different place
                airway = None
                continue
            if airway and points[-1]["key"]:
                for k in self._along(airway, points[-1]["key"], key)[1:-1]:
                    add(k[0], *self.pos[k], key=k, via=airway)
            add(key[0], lat, lon, key=key, via=airway)
            airway = None
        if arr:
            add(arr["ident"], arr["lat"], arr["lon"])
        _drop_spikes(points, unplaced)
        return {"points": [{k: v for k, v in p.items() if k != "key" and v is not None} for p in points],
                "unplaced": unplaced, "source": self.source}

    def _along(self, name: str, a: tuple[str, str], b: tuple[str, str]) -> list[tuple[str, str]]:
        """The fixes on airway `name` from a to b (both included), or just [a, b]."""
        graph = self.airways.get(name, {})
        if a not in graph or b not in graph:
            return [a, b]
        prev: dict = {a: None}
        queue = deque([a])
        while queue:
            k = queue.popleft()
            if k == b:
                path = []
                while k is not None:
                    path.append(k)
                    k = prev[k]
                return [p for p in reversed(path) if p in self.pos] or [a, b]
            for n in graph[k]:
                if n not in prev:
                    prev[n] = k
                    queue.append(n)
            if len(prev) > 2000:
                break
        return [a, b]


def pilot_route(callsign: str, vatsim, airports, navdata: NavData) -> dict | None:
    """A VATSIM pilot's filed route as points on the map, from their departure to their arrival.
    None without a flight plan."""
    fp = vatsim.flight_plan(callsign)
    if fp is None:
        return None

    def airport(code: str) -> dict | None:
        a = airports.get(code) if airports is not None and code else None
        return {"ident": a.ident, "lat": a.lat, "lon": a.lon} if a else None

    dep, arr = airport(fp["departure"]), airport(fp["arrival"])
    out = navdata.route(fp["route"], dep, arr) if fp["route"] else {"points": [], "unplaced": [], "source": ""}
    return {"callsign": callsign, **fp, **out}


def _place(lat: float, lon: float) -> str:
    """Tells points of the same name apart where the data gives no region."""
    return f"{lat:.2f},{lon:.2f}"


def _dist(ref, pos) -> float:
    lat1, lon1 = (ref["lat"], ref["lon"]) if isinstance(ref, dict) else ref
    lat2, lon2 = pos
    return haversine_nm(lat1, lon1, lat2, lon2)


def _sane_leg(prev: dict, arr: dict | None) -> float:
    """How far the next point can be from the last one before it's taken for another place of the
    same name: a long way for an ocean crossing, but not past the destination by much."""
    to_arr = _dist(prev, (arr["lat"], arr["lon"])) if arr else 3000.0
    return max(600.0, to_arr * 1.3 + 250.0)


def _drop_spikes(points: list[dict], unplaced: list[str]) -> None:
    """Take out waypoints that send the line far off and back again: another place of the same name,
    which on a long flight can be within reach. The worst goes first. Airports, and positions written in the route, are where they say they are."""
    while True:
        worst, most = None, 0.0
        for i in range(1, len(points) - 1):
            if not points[i]["key"]:
                continue
            a, p, b = ((q["lat"], q["lon"]) for q in points[i - 1:i + 2])
            straight = _dist(a, b)
            detour = _dist(a, p) + _dist(p, b) - straight
            if detour > max(1000.0, straight) and detour > most:
                worst, most = i, detour
        if worst is None:
            return
        unplaced.append(points.pop(worst)["ident"])


def _version(path: Path) -> int:
    with path.open(encoding="latin-1") as f:
        for _ in range(3):
            m = re.match(r"\s*(\d{3,4})\s+Version", f.readline())
            if m:
                return int(m[1])
    return 0


def _rows(path: Path, numeric: bool = True):
    """The data lines of an X-Plane .dat file, split (header lines, blanks and the 99 end skipped)."""
    with path.open(encoding="latin-1") as f:
        for line in f:
            parts = line.split()
            if len(parts) < 3 or parts[0] in ("I", "A", "99") or parts[1] == "Version":
                continue
            if numeric:
                try:
                    float(parts[0])
                except ValueError:
                    continue
            yield parts

