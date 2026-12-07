import gzip
import json

import pytest

from fstrack import diagrams
from fstrack.diagrams import DiagramError, OpenFreeMapTiles
from fstrack.vector_tiles import decode_layer, layer_geojson, tile_to_lonlat, tiles_covering


# ---- a tiny Mapbox Vector Tile encoder, enough to build test tiles
def varint(n):
    out = bytearray()
    while True:
        b = n & 0x7F
        n >>= 7
        out.append(b | (0x80 if n else 0))
        if not n:
            return bytes(out)


def field(num, payload):
    if isinstance(payload, int):
        return varint(num << 3) + varint(payload)
    if isinstance(payload, str):
        payload = payload.encode()
    return varint(num << 3 | 2) + varint(len(payload)) + payload


def zz(n):
    return (n << 1) ^ (n >> 31)


def geometry(parts, close):
    cmds, x, y = [], 0, 0
    for part in parts:
        pts = part[:-1] if close else part
        cmds.append(1 | 1 << 3)
        cmds += [zz(pts[0][0] - x), zz(pts[0][1] - y)]
        x, y = pts[0]
        if len(pts) > 1:
            cmds.append(2 | (len(pts) - 1) << 3)
            for px, py in pts[1:]:
                cmds += [zz(px - x), zz(py - y)]
                x, y = px, py
        if close:
            cmds.append(7 | 1 << 3)
    return cmds


def packed(nums):
    return b"".join(varint(n) for n in nums)


def tile(layers, extent=4096):
    out = b""
    for name, feats in layers.items():
        keys, values, body = [], [], field(15, 2) + field(1, name)
        for gtype, tags, parts in feats:
            ids = []
            for k, v in tags.items():
                if k not in keys:
                    keys.append(k)
                if v not in values:
                    values.append(v)
                ids += [keys.index(k), values.index(v)]
            f = field(2, packed(ids)) + field(3, gtype) + field(4, packed(geometry(parts, gtype == 3)))
            body += field(2, f)
        body += b"".join(field(3, k) for k in keys)
        body += b"".join(field(4, field(1, v) if isinstance(v, str) else field(5, v)) for v in values)
        body += field(5, extent)
        out += field(3, body)
    return out


SQUARE = [(100, 100), (300, 100), (300, 300), (100, 300), (100, 100)]  # positive area: an exterior ring
HOLE = [(150, 150), (150, 250), (250, 250), (250, 150), (150, 150)]
TILE = tile({
    "water": [(3, {"class": "lake"}, [SQUARE])],
    "aeroway": [
        (1, {"class": "gate", "ref": "A1"}, [[(2048, 2048)]]),
        (1, {"class": "gate", "ref": "X"}, [[(-50, 10)]]),  # in the buffer: a neighbour's point
        (2, {"class": "taxiway", "ref": "B"}, [[(-100, 1000), (1000, 1000)]]),
        (3, {"class": "apron", "rank": 3}, [SQUARE, HOLE]),
    ],
})


def test_decode_layer():
    extent, feats = decode_layer(gzip.compress(TILE), "aeroway")
    assert extent == 4096 and len(feats) == 4
    gtype, tags, parts = feats[3]
    assert gtype == 3 and tags == {"class": "apron", "rank": 3} and parts[0] == SQUARE
    assert decode_layer(TILE, "nope") == (4096, [])


def test_layer_geojson_clips_to_the_tile():
    z, x, y = 14, 2628, 5725
    feats = layer_geojson(TILE, "aeroway", z, x, y)
    conv = tile_to_lonlat(z, x, y, 4096)
    gates = [f for f in feats if f["properties"]["class"] == "gate"]
    assert [g["properties"]["ref"] for g in gates] == ["A1"]
    assert gates[0]["geometry"]["coordinates"] == conv((2048, 2048))
    taxi = next(f for f in feats if f["properties"]["class"] == "taxiway")
    assert taxi["geometry"]["coordinates"] == [conv((0, 1000)), conv((1000, 1000))]
    apron = next(f for f in feats if f["properties"]["class"] == "apron")
    assert apron["geometry"]["type"] == "Polygon" and len(apron["geometry"]["coordinates"]) == 2  # with its hole


def test_tile_maths():
    west, north = tile_to_lonlat(14, 2628, 5725, 4096)((0, 0))
    assert tiles_covering(north - 1e-4, west + 1e-4, north - 1e-4, west + 1e-4, 14) == [(2628, 5725)]
    box = tiles_covering(47.40, -122.35, 47.50, -122.25, 14)
    assert len(box) == 42 and len({x for x, _ in box}) == 6  # 0.1° of longitude ≈ 4.6 tiles at z14


def test_openfreemap_tiles():
    urls = []

    def get(url, timeout=20.0):
        urls.append(url)
        if url == diagrams.TILEJSON_URL:
            return json.dumps({"tiles": ["https://tiles.example/v1/{z}/{x}/{y}.pbf"]}).encode()
        return TILE

    src = OpenFreeMapTiles(get=get)
    feats = src.features(47.449, -122.309, 47.451, -122.307)
    kinds = sorted((f["properties"]["kind"], f["properties"]["ref"]) for f in feats)
    assert kinds == [("apron", None), ("gate", "A1"), ("taxiway", "B")] * (len(urls) - 1)
    assert all(u.startswith("https://tiles.example/v1/14/") for u in urls[1:])
    src.features(47.449, -122.309, 47.451, -122.307)
    assert urls.count(diagrams.TILEJSON_URL) == 1  # TileJSON is cached

    def broken(url, timeout=20.0):
        raise OSError("offline")

    with pytest.raises(DiagramError, match="tiles unavailable"):
        OpenFreeMapTiles(get=broken).features(47.449, -122.309, 47.451, -122.307)
    with pytest.raises(DiagramError, match="too large"):
        src.features(40, -125, 50, -115)
