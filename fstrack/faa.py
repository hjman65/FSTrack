"""US waypoints, navaids and airways from the FAA's public NASR data (a US government work, so in the
public domain). For when there's no X-Plane navigation data: on the phone without a PC, or on a PC
without X-Plane. See navdata.py.

The FAA publishes a new set every 28 days, as a 22 MB zip of everything it has. Only three of its
files are needed, so just those parts of the zip are downloaded (about 3 MB), and what's useful in
them is kept in the data folder as one small file. When a newer set is out it's replaced; if that
can't be downloaded, the old one is used until it can.
"""

from __future__ import annotations

import csv
import gzip
import io
import json
import logging
import urllib.request
import zipfile
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

log = logging.getLogger(__name__)

URL = "https://nfdc.faa.gov/webContent/28DaySub/extra/{}_CSV.zip"
CACHE = "faa_nav.json.gz"
A_CYCLE = date(2026, 11, 26)  # sets come out every 28 days, counted from any one of them
MONTHS = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split()  # not strftime: that follows the PC's language
NOT_ON_ROUTES = {"VOT", "FAN MARKER", "MARINE NDB"}
BLOCK = 256 * 1024


def cycle(today: date) -> date:
    """The day the set in force on `today` came out."""
    return A_CYCLE + timedelta(days=(today - A_CYCLE).days // 28 * 28)


def _get_range(url: str, spec: str, timeout: float = 20.0) -> tuple[bytes, int]:
    """Part of a file, and the size of all of it."""
    req = urllib.request.Request(url, headers={"Range": f"bytes={spec}", "User-Agent": "FSTrack"})
    with urllib.request.urlopen(req, timeout=timeout) as r:  # noqa: S310 - fixed https host
        if r.status != 206:
            raise OSError("the server sent the whole file instead of a part")
        return r.read(), int(r.headers["Content-Range"].rsplit("/", 1)[1])


class _RemoteFile(io.RawIOBase):
    """A file on the web that zipfile can read pieces of, without downloading the rest."""

    def __init__(self, url: str, get_range):
        self._url, self._get = url, get_range
        self._buf, self._size = get_range(url, f"-{BLOCK}")  # the end, where a zip lists its files
        self._start = self._size - len(self._buf)
        self._pos = 0

    def readable(self) -> bool:
        return True

    def seekable(self) -> bool:
        return True

    def tell(self) -> int:
        return self._pos

    def seek(self, offset: int, whence: int = io.SEEK_SET) -> int:
        self._pos = offset + {io.SEEK_SET: 0, io.SEEK_CUR: self._pos, io.SEEK_END: self._size}[whence]
        return self._pos

    def readinto(self, out) -> int:
        if self._pos >= self._size or not len(out):
            return 0
        if not self._start <= self._pos < self._start + len(self._buf):
            end = min(self._size, self._pos + BLOCK) - 1
            self._buf, _ = self._get(self._url, f"{self._pos}-{end}")
            self._start = self._pos
            if not self._buf:
                raise OSError("the download stopped early")
        at = self._pos - self._start
        part = self._buf[at:at + len(out)]
        out[:len(part)] = part
        self._pos += len(part)
        return len(part)


def read_zip(file) -> dict:
    """{"points": [[ident, lat, lon], ...], "airways": [[name, [ident, ...]], ...]}"""
    points, airways = [], []
    with zipfile.ZipFile(file) as z:
        def rows(name: str):
            with z.open(name) as f:
                yield from csv.DictReader(io.TextIOWrapper(f, encoding="latin-1", newline=""))

        for name, ident in (("NAV_BASE.csv", "NAV_ID"), ("FIX_BASE.csv", "FIX_ID")):
            for r in rows(name):
                if r.get("NAV_TYPE") in NOT_ON_ROUTES or r.get("NAV_STATUS") == "SHUTDOWN":
                    continue
                try:
                    points.append([r[ident], round(float(r["LAT_DECIMAL"]), 6), round(float(r["LONG_DECIMAL"]), 6)])
                except ValueError:
                    continue
        for r in rows("AWY_BASE.csv"):
            airways.append([r["AWY_ID"], r["AIRWAY_STRING"].split()])
    if not points:
        raise ValueError("no waypoints in the FAA's data")
    return {"points": points, "airways": airways}


def load(data_dir: Path, download: bool = True, today: date | None = None, get_range=_get_range) -> dict | None:
    """The newest set there is: from the data folder, or downloaded first. None without either."""
    path = data_dir / CACHE
    try:
        have = json.loads(gzip.decompress(path.read_bytes()))
    except (OSError, EOFError, ValueError):
        have = None
    now = cycle(today or datetime.now(timezone.utc).date())
    if not download or (have and have["cycle"] >= now.isoformat()):
        return have
    for day in (now, now - timedelta(days=28)):  # the one before, if the newest isn't up yet
        if have and have["cycle"] >= day.isoformat():
            break
        name = f"{day.day:02d}_{MONTHS[day.month - 1]}_{day.year}"
        try:
            log.info("Downloading the FAA's waypoints and airways (%s)...", name)
            new = {"cycle": day.isoformat(), **read_zip(_RemoteFile(URL.format(name), get_range))}
        except Exception as exc:  # noqa: BLE001 - offline, not published yet, or changed
            log.warning("Couldn't download the FAA's data for %s: %s", name, exc)
            continue
        try:
            data_dir.mkdir(parents=True, exist_ok=True)
            tmp = path.with_suffix(".part")
            tmp.write_bytes(gzip.compress(json.dumps(new, separators=(",", ":")).encode()))
            tmp.replace(path)
        except OSError as exc:
            log.warning("Couldn't save the FAA's data: %s", exc)
        return new
    return have
