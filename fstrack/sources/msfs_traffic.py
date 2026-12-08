"""Other aircraft in MSFS: AI, multiplayer and injected traffic (e.g. SayIntentions and Skynet).

Python-SimConnect only reads the user's aircraft, so this adds one data definition of its
own and asks SimConnect for every aircraft and helicopter within RADIUS_M of the user
(SimConnect_RequestDataOnSimObjectType). Each aircraft arrives as its own
SIMCONNECT_RECV_SIMOBJECT_DATA_BYTYPE message on the library's dispatch thread; we
intercept the ones for our request IDs and pass everything else on to the library.

Each poll() returns what arrived for the previous request and sends the next one, so the
list is about one poll interval old. That also covers "no aircraft in range", for which
SimConnect may send no message at all.
"""

from __future__ import annotations

import ctypes
import logging
import struct
import threading

from ..models import TrafficAircraft

log = logging.getLogger(__name__)

RADIUS_M = 200_000  # SimConnect's maximum (about 108 nm)

# (key, simvar, units) sent as FLOAT64, then (key, simvar, SIMCONNECT_DATATYPE, size) strings.
# The record SimConnect returns is these fields packed back to back, in this order.
FLOAT_VARS: list[tuple[str, bytes, bytes]] = [
    ("lat", b"PLANE LATITUDE", b"Degrees"),
    ("lon", b"PLANE LONGITUDE", b"Degrees"),
    ("alt_ft", b"PLANE ALTITUDE", b"Feet"),
    ("heading", b"PLANE HEADING DEGREES TRUE", b"Degrees"),
    ("gs_kt", b"GROUND VELOCITY", b"Knots"),
    ("vs_fpm", b"VERTICAL SPEED", b"Feet per minute"),
    ("on_ground", b"SIM ON GROUND", b"Bool"),
]
STRING_VARS: list[tuple[str, bytes, int, int]] = [
    ("atc_id", b"ATC ID", 6, 32),  # SIMCONNECT_DATATYPE_STRING32
    ("airline", b"ATC AIRLINE", 7, 64),  # STRING64
    ("flight_no", b"ATC FLIGHT NUMBER", 6, 32),
    ("model", b"ATC MODEL", 6, 32),
    ("atc_type", b"ATC TYPE", 7, 64),
    ("title", b"TITLE", 9, 256),  # STRING256
    # Set for MSFS's own AI traffic (blank for multiplayer and injected traffic).
    ("departure", b"AI TRAFFIC FROMAIRPORT", 6, 32),
    ("arrival", b"AI TRAFFIC TOAIRPORT", 6, 32),
]
RECORD = struct.Struct("<" + "d" * len(FLOAT_VARS) + "".join(f"{size}s" for *_, size in STRING_VARS))


def _text(raw: bytes) -> str:
    s = raw.split(b"\x00", 1)[0].decode("utf-8", "ignore").strip()
    # MSFS often returns localisation keys such as "TT:ATCCOM.AC_MODEL_B738.0.text".
    return "" if s.startswith("TT:") else s


def _model(raw: bytes) -> str:
    s = raw.split(b"\x00", 1)[0].decode("utf-8", "ignore").strip()
    if s.startswith("TT:"):
        return s.split("AC_MODEL_", 1)[1].split(".", 1)[0] if "AC_MODEL_" in s else ""
    return s


def parse_record(raw: bytes, object_id: int) -> TrafficAircraft | None:
    """Decode one aircraft's record (RECORD layout). None if it has no usable position."""
    if len(raw) < RECORD.size:
        return None
    vals = RECORD.unpack_from(raw)
    f = dict(zip((k for k, *_ in FLOAT_VARS), vals[: len(FLOAT_VARS)]))
    s = dict(zip((k for k, *_ in STRING_VARS), vals[len(FLOAT_VARS):]))
    if not (-90 <= f["lat"] <= 90 and -180 <= f["lon"] <= 180) or (f["lat"] == 0 and f["lon"] == 0):
        return None
    atc_id, airline, flight_no = _text(s["atc_id"]), _text(s["airline"]), _text(s["flight_no"])
    # MSFS labels airliners "<airline> <flight number>" and everything else by ATC ID.
    callsign = f"{airline} {flight_no}" if airline and flight_no else atc_id
    return TrafficAircraft(
        id=f"msfs-{object_id}",
        lat=f["lat"],
        lon=f["lon"],
        alt_ft=f["alt_ft"],
        heading=f["heading"] % 360,
        ground_speed_kt=f["gs_kt"],
        vs_fpm=f["vs_fpm"],
        on_ground=f["on_ground"] >= 0.5,
        callsign=callsign,
        atc_id=atc_id,
        type=_model(s["model"]) or _text(s["atc_type"]),
        title=_text(s["title"]),
        departure=_text(s["departure"]).upper(),
        arrival=_text(s["arrival"]).upper(),
    )


class MSFSTraffic:
    """Attach to an open Python-SimConnect connection and poll it for other aircraft."""

    def __init__(self, sm):
        from SimConnect.Constants import SIMCONNECT_UNUSED
        from SimConnect.Enum import SIMCONNECT_DATATYPE, SIMCONNECT_RECV_SIMOBJECT_DATA, SIMCONNECT_SIMOBJECT_TYPE

        self.sm = sm
        self.lock = threading.Lock()
        self.data_offset = SIMCONNECT_RECV_SIMOBJECT_DATA.dwData.offset
        dll, h = sm.dll, sm.hSimConnect
        # Ctypes raises OSError if SimConnect rejects any of these.
        self.def_id = sm.new_def_id().value
        for _, var, units in FLOAT_VARS:
            dll.AddToDataDefinition(h, self.def_id, var, units,
                                    SIMCONNECT_DATATYPE.SIMCONNECT_DATATYPE_FLOAT64, 0, SIMCONNECT_UNUSED)
        for _, var, dtype, _size in STRING_VARS:
            dll.AddToDataDefinition(h, self.def_id, var, None, dtype, 0, SIMCONNECT_UNUSED)
        t = SIMCONNECT_SIMOBJECT_TYPE
        # kind -> (request id, object type, radius)
        self.requests = {
            "user": (sm.new_request_id().value, t.SIMCONNECT_SIMOBJECT_TYPE_USER, 0),
            "aircraft": (sm.new_request_id().value, t.SIMCONNECT_SIMOBJECT_TYPE_AIRCRAFT, RADIUS_M),
            "helicopter": (sm.new_request_id().value, t.SIMCONNECT_SIMOBJECT_TYPE_HELICOPTER, RADIUS_M),
        }
        self.kind_by_request = {req: kind for kind, (req, _, _) in self.requests.items()}
        self.pending: dict[int, TrafficAircraft] = {}
        self.user_object: int | None = None

        library_handler = sm.handle_simobject_event

        def handler(obj):
            if obj.dwRequestID in self.kind_by_request:
                self._on_data(obj)
            else:
                library_handler(obj)

        sm.handle_simobject_event = handler  # the dispatch thread looks this up on every message

    def _on_data(self, obj) -> None:
        try:
            if obj.dwSize < self.data_offset + RECORD.size:
                return
            kind = self.kind_by_request[obj.dwRequestID]
            if kind == "user":
                self.user_object = obj.dwObjectID
                return
            raw = ctypes.string_at(ctypes.addressof(obj) + self.data_offset, RECORD.size)
            ac = parse_record(raw, obj.dwObjectID)
            if ac is not None:
                with self.lock:
                    self.pending[obj.dwObjectID] = ac
        except Exception:  # noqa: BLE001 - never break the library's dispatch thread
            log.exception("Couldn't read a traffic record")

    def poll(self) -> list[TrafficAircraft]:
        with self.lock:
            found, self.pending = self.pending, {}
        user = self.user_object
        dll, h = self.sm.dll, self.sm.hSimConnect
        for req, obj_type, radius in self.requests.values():
            dll.RequestDataOnSimObjectType(h, req, self.def_id, radius, obj_type)
        return [ac for oid, ac in found.items() if oid != user]
