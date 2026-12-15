import base64
import struct
import zlib

import pytest

from fstrack.gfs import RETRY_S, GfsError, GfsRadar, decode


def pack(values, columns, ref=0.0, decimals=0, template=0, refs_bits=16, group=40):
    """A GRIB2 message the way GFS writes them: whole numbers, second-order differences, in groups."""
    N = len(values)
    diffs = [0, 0] + [values[i] - 2 * values[i - 1] + values[i - 2] for i in range(2, N)]
    low = min(diffs)
    groups = [[d - low for d in diffs[i:i + group]] for i in range(0, N, group)]

    def bits(numbers, size):
        n = 0
        text = "".join(format(v, f"0{size}b") for v in numbers) if size else ""
        n = len(text)
        return int(text.ljust((n + 7) // 8 * 8, "0"), 2).to_bytes((n + 7) // 8, "big") if n else b""

    def sign(v, size):
        return (abs(v) | ((1 << (8 * size - 1)) if v < 0 else 0)).to_bytes(size, "big")
    refs = [min(g) for g in groups]
    widths = [(max(g) - min(g)).bit_length() for g in groups]
    body = "".join(format(v - r, f"0{w}b") for g, r, w in zip(groups, refs, widths) if w for v in g)
    data = (sign(values[0], 2) + sign(values[1], 2) + sign(low, 2) + bits(refs, refs_bits) + bits(widths, 4)
            + (int(body.ljust((len(body) + 7) // 8 * 8, "0"), 2).to_bytes((len(body) + 7) // 8, "big") if body else b""))
    packing = (struct.pack(">IH", N, 3) + struct.pack(">f", ref) + sign(0, 2) + sign(decimals, 2) + bytes([refs_bits, 0, 1, 0]) + b"\0" * 8
               + struct.pack(">I", len(groups)) + bytes([0, 4]) + struct.pack(">IBI", group, 1, len(groups[-1])) + bytes([0, 2, 2]))

    def section(number, content):
        return struct.pack(">IB", len(content) + 5, number) + content
    grid = bytearray(67)
    grid[7:9] = struct.pack(">H", template)
    grid[25:33] = struct.pack(">II", columns, N // columns)
    grid[41:45] = struct.pack(">I", 88_500_000)
    msg = section(1, b"\0" * 16) + section(3, bytes(grid)) + section(4, b"\0" * 29) + section(5, packing) + section(6, b"\xff") + section(7, data) + b"7777"
    return b"GRIB\0\0\0\x02" + struct.pack(">Q", len(msg) + 16) + msg


COLUMNS, ROWS = 96, 48
STORM = 20 * COLUMNS + 30


def rain(micrograms):
    """A field with one storm, its rain in millionths of a mm a second."""
    return pack([micrograms if i == STORM else 0 for i in range(COLUMNS * ROWS)], COLUMNS, decimals=6, template=40)


SNOW = pack([1 if y < 12 else 0 for y in range(25) for _ in range(48)], 48)  # the northern half, on a coarser grid


def test_decode():
    values = [(i * 7919) % 83 for i in range(COLUMNS * ROWS)]
    msg = pack(values, COLUMNS, ref=-20.0)
    columns, rows, top, got = decode(msg)
    assert (columns, rows, top) == (COLUMNS, ROWS, 88.5) and list(got) == [v - 20.0 for v in values]
    for bad in (b"<html>", msg[:200], msg[:400] + b"7777", pack(values, COLUMNS, template=30)):
        with pytest.raises((GfsError, KeyError, IndexError, ValueError, struct.error)):
            decode(bad)


class Noaa:
    """`rates`: hour ahead -> that hour's own rain. The files hold averages since the last 6-hour mark."""

    def __init__(self, rates):
        self.rates, self.asked, self.down = rates, [], False

    def __call__(self, url, start=None, end=None):
        if self.down:
            raise GfsError("offline")
        name = url.split("/")[-1]
        hour = int(name.removesuffix(".idx").removesuffix(".grib2")[-3:])
        if "gfs.20261215/00/" not in url or hour not in self.rates:
            return None
        self.asked.append(name)
        since = (hour - 1) // 6 * 6
        if name.endswith(".idx") and "sflux" in name:
            return f"""1:0:d=2026121500:PRATE:surface:{hour} hour fcst:
2:900:d=2026121500:PRATE:surface:{since}-{hour} hour ave fcst:
3:1800:d=2026121500:VIS:surface:{hour} hour fcst:
""".encode()
        if name.endswith(".idx"):
            return f"""1:0:d=2026121500:CSNOW:surface:{since}-{hour} hour ave fcst:
2:900:d=2026121500:CSNOW:surface:{hour} hour fcst:
3:1800:d=2026121500:VIS:surface:{hour} hour fcst:
""".encode()
        assert (start, end) == (900, 1799)
        hours = range(since + 1, hour + 1)
        return rain(sum(self.rates[h] for h in hours) // len(hours)) if "sflux" in name else SNOW


def pixels(png):
    raw, at, data = base64.b64decode(png), 8, b""
    while at < len(raw):
        n = struct.unpack(">I", raw[at:at + 4])[0]
        if raw[at + 4:at + 8] == b"IDAT":
            data += raw[at + 8:at + 8 + n]
        at += 12 + n
    return zlib.decompress(data)


def storm(frame):
    """Red and green where the storm is."""
    at = 20 * (COLUMNS * 3 + 1) + 1 + (COLUMNS // 2 + 30) * 3  # the picture starts at 180W
    return tuple(pixels(frame["png"])[at:at + 2])


def test_the_hours_around_now_from_the_newest_run_there_is():
    # 1.15 mm an hour is 24 dBZ, 110 steps of 0.4 from -20; ten times as much is 40 dBZ, 150 steps.
    noaa, t = Noaa({1: 0, 2: 0, 3: 0, 4: 0, 5: 320, 6: 3200, 7: 320}), [1797312600.0]  # 2026-12-15 05:30Z
    radar = GfsRadar(download=noaa, clock=lambda: t[0])
    d = radar.get()
    assert [f["time"] - t[0] for f in d["frames"]] == [0, 3600]
    assert all(f["run"] == 1797292800 for f in d["frames"])  # the 06Z run isn't out yet: 00Z's
    assert (d["frames"][0]["top"], round(d["frames"][0]["step"], 3)) == (88.5, 3.766)
    assert [storm(f) for f in d["frames"]] == [(150, 255), (110, 255)]  # each hour's own rain, not the average
    assert pixels(d["frames"][0]["png"])[1] == 0
    asked = len(noaa.asked)
    radar.get()
    assert len(noaa.asked) == asked  # kept


def test_the_next_hour_takes_one_rain_file_and_the_gone_one_is_let_go():
    noaa, t = Noaa(dict.fromkeys(range(1, 7), 320)), [1797292800.0 + 3.6 * 3600]  # hours 4 (middle 3.5) and 5
    radar = GfsRadar(download=noaa, clock=lambda: t[0])
    radar.get()
    assert len([a for a in noaa.asked if a.endswith("grib2")]) == 3  # hours 3, 4 and 5
    noaa.asked.clear()
    t[0] += 3600
    assert len(radar.get()["frames"]) == 2 and len(radar._frames) == 2
    assert [a for a in noaa.asked if a.endswith("grib2")] == ["gfs.t00z.sfluxgrbf006.grib2"]


def test_offline():
    noaa, t = Noaa({}), [1797292800.0 + 0.6 * 3600]
    noaa.down = True
    radar = GfsRadar(download=noaa, clock=lambda: t[0])
    with pytest.raises(GfsError):
        radar.get()
    noaa.down, noaa.rates = False, {1: 320}
    with pytest.raises(GfsError):
        radar.get()  # not asked again at once
    t[0] += RETRY_S
    assert len(radar.get()["frames"]) == 1
    noaa.down = True
    t[0] += 2 * 3600
    assert len(radar.get()["frames"]) == 1  # old, but better than nothing
    t[0] += 3 * 3600
    with pytest.raises(GfsError):
        radar.get()
