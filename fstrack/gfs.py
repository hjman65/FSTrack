"""Rain and snow for the whole world from NOAA's global forecast model (GFS), oceans included.

GFS runs four times a day and forecasts every hour. NOAA puts the files on Amazon's open data store:
public domain, no key. They're hundreds of MB each, but come with an index, so only the parts needed
are downloaded:
- how hard it rains, on the model's own grid (about 13 km), some 2.4 MB an hour;
- whether what falls is snow, on a quarter-degree grid, some 40 KB an hour.
Nothing is kept on disk, only in memory, and only for the hours around now; and nothing is
downloaded unless a page asks (the weather layer is on).

Rain comes as the average since the model's last 6-hour mark ("0-5 hour ave"). Five times that less
four times the 4 hours' average is the fifth hour's own. Each picture is thus an hour's average, and
stands for the middle of its hour.

The files are GRIB2, the weather services' own format. decode() reads the one way of packing GFS
uses (data representation template 5.3), with nothing but the standard library.
"""

from __future__ import annotations

import base64
import logging
import math
import struct
import threading
import time
import urllib.error
import urllib.request
import zlib
from array import array
from datetime import datetime, timedelta, timezone
from itertools import accumulate

from . import __version__

log = logging.getLogger(__name__)

URL = "https://noaa-gfs-bdp-pds.s3.amazonaws.com/gfs.{day}/{run:02d}/atmos/gfs.t{run:02d}z."
RAIN_FILE, SNOW_FILE = "sfluxgrbf{hour:03d}.grib2", "pgrb2.0p25.f{hour:03d}"
RUNS_BACK = 5  # how many runs (6 hours apart) to look through for one with the hour wanted
RETRY_S = 120  # after a failure
DBZ_LOW, DBZ_STEP = -20.0, 0.4  # a picture's red: 0 is no rain, otherwise steps of 0.4 dBZ from -20
RAIN_MIN = 0.05  # mm an hour: less is left out


class GfsError(Exception):
    pass


def _download(url: str, start: int | None = None, end: int | None = None) -> bytes | None:
    """The file, or its bytes from `start` to `end`. None when it isn't there (yet)."""
    headers = {"User-Agent": f"FSTrack/{__version__}"}
    if start is not None:
        headers["Range"] = f"bytes={start}-{end}"
    try:
        with urllib.request.urlopen(urllib.request.Request(url, headers=headers), timeout=30) as r:  # noqa: S310 - fixed https host
            if start is not None and r.status != 206:
                raise GfsError("NOAA sent the whole file instead of a part")
            return r.read()
    except urllib.error.HTTPError as exc:
        if exc.code in (403, 404):
            return None
        raise GfsError(f"NOAA's weather data is unavailable ({exc.code})") from exc
    except OSError as exc:
        raise GfsError(f"NOAA's weather data is unavailable: {exc}") from exc


def _signed(b: bytes) -> int:
    """GRIB's negative numbers: the first bit is the sign, the rest the size."""
    n, top = int.from_bytes(b, "big"), 1 << (8 * len(b) - 1)
    return -(n - top) if n >= top else n


def _ints(data: bytes, at: int, count: int, bits: int) -> tuple[list[int], int]:
    """`count` numbers of `bits` bits each from byte `at`, and the byte after them."""
    if not bits:
        return [0] * count, at
    out, mask = [], (1 << bits) - 1
    for i in range(0, count, 64):  # 64 numbers take a whole number of bytes
        n = min(64, count - i)
        size = (n * bits + 7) // 8
        pos = at + i * bits // 8
        word = int.from_bytes(data[pos:pos + size], "big") >> (size * 8 - n * bits)
        out += [(word >> (bits * k)) & mask for k in range(n - 1, -1, -1)]
    return out, at + (count * bits + 7) // 8


def decode(msg: bytes) -> tuple[int, int, float, array]:
    """One GRIB2 message with a global grid: its columns, its rows, the latitude of its first row,
    and its values, row by row from the north, each from longitude 0 eastwards."""
    if msg[:4] != b"GRIB" or len(msg) < 20 or msg[7] != 2:
        raise GfsError("NOAA sent something unreadable")
    sections, p = {}, 16
    while msg[p:p + 4] != b"7777":
        if p + 5 > len(msg):
            raise GfsError("NOAA's data was cut short")
        size, number = struct.unpack(">IB", msg[p:p + 5])
        if size < 5:
            raise GfsError("NOAA sent something unreadable")
        sections[number] = msg[p:p + size]
        p += size
    grid, packing, data = sections[3], sections[5], sections[7]
    columns, rows, first_lat, first_lon = struct.unpack(">IIxxxxxxxxII", grid[30:54])
    # Evenly spaced (0) or Gaussian (40, all but evenly spaced), from the north-west, nothing left out.
    if grid[12:14] not in (b"\0\0", b"\0\x28") or first_lon or grid[71] or sections[6][5] != 255:
        raise GfsError("NOAA's grid has changed")
    total, template = struct.unpack(">IH", packing[5:11])
    if template != 3 or total != columns * rows or packing[22]:
        raise GfsError("NOAA's data is packed in a new way")
    base = struct.unpack(">f", packing[11:15])[0]
    scale = 2.0 ** _signed(packing[15:17]) / 10.0 ** _signed(packing[17:19])
    base /= 10.0 ** _signed(packing[17:19])
    groups = int.from_bytes(packing[31:35], "big")
    width_ref, width_bits = packing[35], packing[36]
    length_ref, length_step = int.from_bytes(packing[37:41], "big"), packing[41]
    last_length, length_bits = int.from_bytes(packing[42:46], "big"), packing[46]
    order, octets = packing[47], packing[48]

    # First the numbers the differences start from, then each group's lowest value, width and length.
    at = 5
    first = []
    for _ in range(order):
        first.append(_signed(data[at:at + octets]))
        at += octets
    lowest = _signed(data[at:at + octets])
    at += octets
    refs, at = _ints(data, at, groups, packing[19])
    widths, at = _ints(data, at, groups, width_bits)
    lengths, at = _ints(data, at, groups, length_bits)
    lengths = [length_ref + n * length_step for n in lengths]
    lengths[-1] = last_length

    values = array("i")  # an array, as a list of millions of numbers takes far more memory
    bit = at * 8
    for ref, extra, n in zip(refs, widths, lengths):
        width, ref = width_ref + extra, ref + lowest
        if not width:
            values.extend([ref] * n)
            continue
        end = bit + width * n
        word = int.from_bytes(data[bit >> 3:(end + 7) >> 3], "big") >> (-end % 8)
        mask = (1 << width) - 1
        values.extend([((word >> s) & mask) + ref for s in range(width * (n - 1), -1, -width)])
        bit = end
    if len(values) != total or order not in (1, 2):
        raise GfsError("NOAA's data doesn't add up")
    # What's packed are differences between neighbours (order 1), or differences of those (order 2).
    for k, v in enumerate(first):
        values[k] = v
    if order == 2:
        values[1] -= first[0]  # the first difference; the rest are differences of differences
        start, values[0] = values[0], 0
        values = array("i", accumulate(values))
        values[0] = start
    values = array("i", accumulate(values))
    return columns, rows, first_lat / 1e6, array("f", (base + v * scale for v in values))


def _png(rows: list[bytes]) -> bytes:
    """An 8-bit RGB picture."""
    def chunk(kind: bytes, body: bytes) -> bytes:
        return struct.pack(">I", len(body)) + kind + body + struct.pack(">I", zlib.crc32(kind + body))
    head = struct.pack(">IIBBBBB", len(rows[0]) // 3, len(rows), 8, 2, 0, 0, 0)
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", head)
            + chunk(b"IDAT", zlib.compress(b"".join(b"\0" + r for r in rows), 6)) + chunk(b"IEND", b""))


# The echo a radar would show for a rain rate (Marshall-Palmer), as a picture's red, for each 0.01 mm an hour.
_RED = bytes(0 if n < RAIN_MIN * 100 else max(1, min(255, round((10 * math.log10(200 * (n / 100) ** 1.6) - DBZ_LOW) / DBZ_STEP)))
             for n in range(20001))


def picture(columns: int, rows: int, rain: array, snow: tuple[int, int, float, array]) -> bytes:
    """The grid as a picture the page turns into map tiles, from 180W: red is the echo, green is
    255 where it's snow. `rain` is in mm an hour; `snow` is a decoded grid of its own."""
    out, half = [], columns // 2
    snow_columns, snow_rows, _, snowing = snow
    at = [round(((x + half) % columns) * snow_columns / columns) % snow_columns for x in range(columns)]
    greens: dict[int, bytes] = {}
    for y in range(rows):
        line = rain[y * columns:(y + 1) * columns]
        red = bytes([_RED[0 if v <= 0 else 20000 if v >= 200 else int(v * 100)] for v in line])
        row = bytearray(columns * 3)
        row[0::3] = red[half:] + red[:half]
        near = min(snow_rows - 1, round((y + 0.5) / rows * (snow_rows - 1)))
        if near not in greens:
            flags = bytes(255 if v >= 0.5 else 0 for v in snowing[near * snow_columns:(near + 1) * snow_columns])
            greens = {near: bytes([flags[x] for x in at])}
        row[1::3] = greens[near]
        out.append(bytes(row))
    return _png(out)


class GfsRadar:
    """The pictures for the hour before now and the hour after (the middles of them). The page blends
    them for the minutes in between, so the weather moves on steadily instead of jumping once an hour."""

    def __init__(self, download=_download, clock=time.time):
        self._download = download
        self._clock = clock
        self._lock = threading.Lock()  # held while downloading: everyone else waits for the same pictures
        self._frames: dict[int, dict] = {}  # time -> picture
        self._average: tuple | None = None  # the last average used (run, hours ahead, grid): the next hour needs it
        self._failed: tuple[float, str] = (float("-inf"), "")

    def _part(self, run: datetime, file: str, hour: int, name: str, what: str) -> bytes | None:
        """One field of a forecast file, or None when the file isn't there (yet)."""
        url = (URL + file).format(day=run.strftime("%Y%m%d"), run=run.hour, hour=hour)
        index = self._download(url + ".idx")
        if index is None:
            return None
        lines = [line.split(":") for line in index.decode("ascii", "replace").splitlines() if line.count(":") >= 5]
        for this, after in zip(lines, lines[1:]):
            if this[3] == name and this[5] == what:
                return self._download(url, int(this[1]), int(after[1]) - 1)
        raise GfsError("NOAA's data has no rain in it")

    def _rain_average(self, run: datetime, hour: int) -> tuple | None:
        if self._average and self._average[:2] == (run, hour):
            return self._average[2]
        body = self._part(run, RAIN_FILE, hour, "PRATE", f"{(hour - 1) // 6 * 6}-{hour} hour ave fcst")
        return decode(body) if body else None

    def _load(self, middle: int) -> dict:
        """The picture for the hour with its middle at `middle`, from the newest run that has it."""
        end = datetime.fromtimestamp(middle + 1800, timezone.utc)
        newest = (end - timedelta(hours=1)).replace(hour=(end - timedelta(hours=1)).hour // 6 * 6)
        for back in range(RUNS_BACK):
            run = newest - timedelta(hours=6 * back)
            hour = int((end - run).total_seconds() // 3600)
            snow = self._part(run, SNOW_FILE, hour, "CSNOW", f"{hour} hour fcst")  # the small one first
            n = (hour - 1) % 6 + 1  # hours in the average
            before = self._rain_average(run, hour - 1) if snow and n > 1 else None
            now = self._rain_average(run, hour) if snow and (before or n == 1) else None
            if not now:
                continue
            columns, rows, top, average = now
            if before:
                rain = array("f", ((a * n - b * (n - 1)) * 3600 for a, b in zip(average, before[3])))
            else:
                rain = array("f", (a * 3600 for a in average))
            self._average = (run, hour, now)
            log.info("NOAA weather for the hour to %s, from the %s run", end.strftime("%d %H:%MZ"), run.strftime("%d %HZ"))
            return {"time": middle, "run": int(run.timestamp()), "top": top, "step": 2 * top / (rows - 1),
                    "png": base64.b64encode(picture(columns, rows, rain, decode(snow))).decode()}
        raise GfsError("NOAA has no weather for this hour yet")

    def get(self) -> dict:
        """{"now", "low", "step", "frames"}: one or two pictures, earliest first. Their "top" is the
        latitude of the first row, their "step" the degrees between rows."""
        with self._lock:
            now = self._clock()
            before = int((now - 1800) // 3600) * 3600 + 1800
            for at in (before, before + 3600):
                if at in self._frames or now - self._failed[0] < RETRY_S:
                    continue
                try:
                    self._frames[at] = self._load(at)
                except GfsError as exc:
                    self._failed = (now, str(exc))
                except (KeyError, IndexError, ValueError, OverflowError, struct.error) as exc:
                    log.warning("Couldn't read NOAA's weather: %r", exc)
                    self._failed = (now, "NOAA's weather data couldn't be read")
            # The hours gone by are let go; only while offline are up to 3 hours old ones better than nothing.
            current = [self._frames[t] for t in (before, before + 3600) if t in self._frames]
            oldest = before if current else before - 3 * 3600
            self._frames = {t: f for t, f in self._frames.items() if t >= oldest}
            frames = current or [self._frames[t] for t in sorted(self._frames)[-1:]]
            if not frames:
                raise GfsError(self._failed[1])
            return {"now": now, "low": DBZ_LOW, "step": DBZ_STEP, "frames": frames}
