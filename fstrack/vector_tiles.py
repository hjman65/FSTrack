"""Just enough of the Mapbox Vector Tile format (protobuf) to read one layer as GeoJSON.

Spec: https://github.com/mapbox/vector-tile-spec/tree/master/2.1. No dependencies: tiles
are small, and a full protobuf library would be overkill for this one job.

Geometry is clipped to the tile itself (tiles carry a buffer of their neighbours' data), so
a feature spanning several tiles comes back as pieces that meet exactly at the tile edges
instead of overlapping.
"""

from __future__ import annotations

import gzip
import math
import struct

GEOM_POINT, GEOM_LINE, GEOM_POLYGON = 1, 2, 3


# ----------------------------------------------------------------- protobuf
def _varint(b: bytes, i: int) -> tuple[int, int]:
    result = shift = 0
    while True:
        x = b[i]
        i += 1
        result |= (x & 0x7F) << shift
        if x < 0x80:
            return result, i
        shift += 7


def _fields(b: bytes):
    """(field number, value) for each field; length-delimited values come back as bytes."""
    i, n = 0, len(b)
    while i < n:
        key, i = _varint(b, i)
        field, wire = key >> 3, key & 7
        if wire == 0:
            value, i = _varint(b, i)
        elif wire == 2:
            size, i = _varint(b, i)
            value, i = b[i:i + size], i + size
        elif wire == 5:
            value, i = b[i:i + 4], i + 4
        elif wire == 1:
            value, i = b[i:i + 8], i + 8
        else:
            raise ValueError(f"unsupported protobuf wire type {wire}")
        yield field, value


def _value(b: bytes):
    for field, v in _fields(b):
        if field == 1:
            return v.decode("utf-8", "replace")
        if field == 2:
            return struct.unpack("<f", v)[0]
        if field == 3:
            return struct.unpack("<d", v)[0]
        if field in (4, 5):
            return v
        if field == 6:
            return (v >> 1) ^ -(v & 1)
        if field == 7:
            return bool(v)
    return None


def _packed(b: bytes) -> list[int]:
    out, i = [], 0
    while i < len(b):
        v, i = _varint(b, i)
        out.append(v)
    return out


def _zigzag(n: int) -> int:
    return (n >> 1) ^ -(n & 1)


def _geometry(cmds: list[int]) -> list[list[tuple[int, int]]]:
    """Decode drawing commands into parts (point sets, lines or rings) in tile coordinates."""
    parts: list[list[tuple[int, int]]] = []
    x = y = i = 0
    current: list[tuple[int, int]] = []
    while i < len(cmds):
        cmd, count = cmds[i] & 7, cmds[i] >> 3
        i += 1
        if cmd == 1:  # MoveTo: starts a new part
            for _ in range(count):
                x += _zigzag(cmds[i]); y += _zigzag(cmds[i + 1]); i += 2
                if current:
                    parts.append(current)
                current = [(x, y)]
        elif cmd == 2:  # LineTo
            for _ in range(count):
                x += _zigzag(cmds[i]); y += _zigzag(cmds[i + 1]); i += 2
                current.append((x, y))
        elif cmd == 7:  # ClosePath
            if current:
                current.append(current[0])
        else:
            break
    if current:
        parts.append(current)
    return parts


def decode_layer(tile: bytes, name: str) -> tuple[int, list[tuple[int, dict, list]]]:
    """(extent, [(geometry type, tags, parts)]) for one named layer of a tile."""
    if tile[:2] == b"\x1f\x8b":
        tile = gzip.decompress(tile)
    for field, layer in _fields(tile):
        if field != 3:
            continue
        lname, extent, keys, values, feats = None, 4096, [], [], []
        for lf, v in _fields(layer):
            if lf == 1:
                lname = v.decode("utf-8", "replace")
            elif lf == 5:
                extent = v
            elif lf == 3:
                keys.append(v.decode("utf-8", "replace"))
            elif lf == 4:
                values.append(_value(v))
            elif lf == 2:
                feats.append(v)
        if lname != name:
            continue
        out = []
        for fb in feats:
            tags, gtype, geom = {}, 0, []
            for ff, v in _fields(fb):
                if ff == 2:
                    ids = _packed(v)
                    for k in range(0, len(ids) - 1, 2):
                        tags[keys[ids[k]]] = values[ids[k + 1]]
                elif ff == 3:
                    gtype = v
                elif ff == 4:
                    geom = _packed(v)
            out.append((gtype, tags, _geometry(geom)))
        return extent, out
    return 4096, []


# ----------------------------------------------------------------- clipping
def _clip_polygon(ring, lo: float, hi: float):
    """Sutherland-Hodgman against the square [lo, hi]^2. Returns a closed ring or []."""
    pts = ring[:-1] if len(ring) > 1 and ring[0] == ring[-1] else ring
    for axis, bound, keep_above in ((0, lo, True), (0, hi, False), (1, lo, True), (1, hi, False)):
        if not pts:
            return []
        inside = (lambda p: p[axis] >= bound) if keep_above else (lambda p: p[axis] <= bound)
        out = []
        prev = pts[-1]
        for cur in pts:
            if inside(cur):
                if not inside(prev):
                    out.append(_cross(prev, cur, axis, bound))
                out.append(cur)
            elif inside(prev):
                out.append(_cross(prev, cur, axis, bound))
            prev = cur
        pts = out
    return pts + [pts[0]] if len(pts) >= 3 else []


def _cross(a, b, axis, bound):
    t = (bound - a[axis]) / (b[axis] - a[axis])
    return (a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1]))


def _clip_line(line, lo: float, hi: float):
    """Liang-Barsky per segment; returns the pieces of the line inside the square."""
    pieces, current = [], []
    for a, b in zip(line, line[1:]):
        t0, t1, dx, dy = 0.0, 1.0, b[0] - a[0], b[1] - a[1]
        ok = True
        for p, q in ((-dx, a[0] - lo), (dx, hi - a[0]), (-dy, a[1] - lo), (dy, hi - a[1])):
            if p == 0:
                if q < 0:
                    ok = False
                    break
            else:
                t = q / p
                if p < 0:
                    t0 = max(t0, t)
                else:
                    t1 = min(t1, t)
        if not ok or t0 > t1:
            if len(current) >= 2:
                pieces.append(current)
            current = []
            continue
        s = (a[0] + t0 * dx, a[1] + t0 * dy)
        e = (a[0] + t1 * dx, a[1] + t1 * dy)
        if not current or current[-1] != s:
            if len(current) >= 2:
                pieces.append(current)
            current = [s]
        current.append(e)
        if t1 < 1:  # left the tile: this piece ends here
            pieces.append(current)
            current = []
    if len(current) >= 2:
        pieces.append(current)
    return pieces


def _signed_area(ring) -> float:
    return sum(a[0] * b[1] - b[0] * a[1] for a, b in zip(ring, ring[1:])) / 2


# ------------------------------------------------------------------ GeoJSON
def tile_to_lonlat(z: int, x: int, y: int, extent: int):
    n = 2 ** z

    def conv(p):
        lon = (x + p[0] / extent) / n * 360 - 180
        lat = math.degrees(math.atan(math.sinh(math.pi * (1 - 2 * (y + p[1] / extent) / n))))
        return [round(lon, 7), round(lat, 7)]

    return conv


def layer_geojson(tile: bytes, layer: str, z: int, x: int, y: int) -> list[dict]:
    """GeoJSON features (tags as properties) for one layer of tile z/x/y, clipped to the tile."""
    extent, feats = decode_layer(tile, layer)
    conv = tile_to_lonlat(z, x, y, extent)
    out = []
    for gtype, tags, parts in feats:
        if gtype == GEOM_POINT:
            for part in parts:
                for p in part:
                    if 0 <= p[0] < extent and 0 <= p[1] < extent:  # buffer points belong to a neighbour
                        out.append({"type": "Feature", "properties": tags, "geometry": {"type": "Point", "coordinates": conv(p)}})
        elif gtype == GEOM_LINE:
            for part in parts:
                for piece in _clip_line(part, 0, extent):
                    out.append({"type": "Feature", "properties": tags,
                                "geometry": {"type": "LineString", "coordinates": [conv(p) for p in piece]}})
        elif gtype == GEOM_POLYGON:
            # In tile coordinates (y down) exterior rings have positive area, holes negative.
            polygons: list[list] = []
            for part in parts:
                area = _signed_area(part)
                ring = _clip_polygon(part, 0, extent)
                if not ring:
                    continue
                coords = [conv(p) for p in ring]
                if area > 0 or not polygons:
                    polygons.append([coords])
                else:
                    polygons[-1].append(coords)
            for poly in polygons:
                out.append({"type": "Feature", "properties": tags, "geometry": {"type": "Polygon", "coordinates": poly}})
    return out


def tiles_covering(south: float, west: float, north: float, east: float, z: int) -> list[tuple[int, int]]:
    n = 2 ** z

    def tx(lon):
        return min(n - 1, max(0, int((lon + 180) / 360 * n)))

    def ty(lat):
        lat = max(-85.0511, min(85.0511, lat))
        return min(n - 1, max(0, int((1 - math.asinh(math.tan(math.radians(lat))) / math.pi) / 2 * n)))

    return [(x, y) for x in range(tx(west), tx(east) + 1) for y in range(ty(north), ty(south) + 1)]
