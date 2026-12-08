"""MSFS traffic: record decoding, and the SimConnect plumbing against a stand-in library.

Python-SimConnect only installs on Windows, so the stand-in mirrors the parts we use:
the receive struct layout (from SimConnect/Enum.py), new_def_id/new_request_id, the dll
calls, and the dispatch thread calling sm.handle_simobject_event for each message.
"""

import ctypes
import sys
import types
from ctypes import Structure
from enum import IntEnum

import pytest

from fstrack.sources import msfs_traffic
from fstrack.sources.msfs_traffic import RECORD, MSFSTraffic, parse_record


def record(lat=47.5, lon=-122.3, alt=5000.0, hdg=370.0, gs=250.0, vs=-500.0, gnd=0.0,
           atc_id=b"N12345", airline=b"", flight_no=b"", model=b"", atc_type=b"", title=b"Test Plane",
           dep=b"", arr=b"") -> bytes:
    return RECORD.pack(lat, lon, alt, hdg, gs, vs, gnd, atc_id, airline, flight_no, model, atc_type, title, dep, arr)


# ------------------------------------------------------------------ decoding
def test_parse_record_general_aviation_uses_atc_id():
    a = parse_record(record(model=b"TT:ATCCOM.AC_MODEL_C172.0.text"), 7)
    assert (a.id, a.callsign, a.atc_id, a.type, a.title) == ("msfs-7", "N12345", "N12345", "C172", "Test Plane")
    assert a.heading == pytest.approx(10.0) and a.alt_ft == 5000 and not a.on_ground


def test_parse_record_airliner_uses_airline_and_flight_number():
    a = parse_record(record(atc_id=b"N801DN", airline=b"Delta", flight_no=b"412", model=b"A321", gnd=1.0), 9)
    assert a.callsign == "Delta 412" and a.atc_id == "N801DN" and a.type == "A321" and a.on_ground
    assert (a.departure, a.arrival) == ("", "")


def test_parse_record_reads_ai_flight_plan_airports():
    a = parse_record(record(dep=b"kjfk", arr=b"EGLL"), 3)
    assert (a.departure, a.arrival) == ("KJFK", "EGLL")


def test_parse_record_skips_localisation_keys_and_bad_positions():
    a = parse_record(record(airline=b"TT:ATCCOM.AIRLINE.X", flight_no=b"12", atc_type=b"TT:ATCCOM.ATC_NAME"), 1)
    assert a.callsign == "N12345" and a.type == ""  # a TT: airline is not a real airline name
    assert parse_record(record(lat=0.0, lon=0.0), 1) is None
    assert parse_record(record(lat=95.0), 1) is None
    assert parse_record(b"short", 1) is None


# ------------------------------------------------------------------ plumbing
class RECV(Structure):  # same layout as Python-SimConnect's SIMCONNECT_RECV_SIMOBJECT_DATA
    _fields_ = [("dwSize", ctypes.c_uint32), ("dwVersion", ctypes.c_uint32), ("dwID", ctypes.c_uint32),
                ("dwRequestID", ctypes.c_uint32), ("dwObjectID", ctypes.c_uint32), ("dwDefineID", ctypes.c_uint32),
                ("dwFlags", ctypes.c_uint32), ("dwentrynumber", ctypes.c_uint32), ("dwoutof", ctypes.c_uint32),
                ("dwDefineCount", ctypes.c_uint32), ("dwData", ctypes.c_uint32 * 8192)]


@pytest.fixture
def fake_library(monkeypatch):
    class DATATYPE(IntEnum):
        SIMCONNECT_DATATYPE_FLOAT64 = 4

    class OBJTYPE(IntEnum):
        SIMCONNECT_SIMOBJECT_TYPE_USER = 0
        SIMCONNECT_SIMOBJECT_TYPE_AIRCRAFT = 2
        SIMCONNECT_SIMOBJECT_TYPE_HELICOPTER = 3

    enum = types.ModuleType("SimConnect.Enum")
    enum.SIMCONNECT_DATATYPE, enum.SIMCONNECT_SIMOBJECT_TYPE = DATATYPE, OBJTYPE
    enum.SIMCONNECT_RECV_SIMOBJECT_DATA = RECV
    consts = types.ModuleType("SimConnect.Constants")
    consts.SIMCONNECT_UNUSED = 0xFFFFFFFF
    pkg = types.ModuleType("SimConnect")
    for name, mod in (("SimConnect", pkg), ("SimConnect.Enum", enum), ("SimConnect.Constants", consts)):
        monkeypatch.setitem(sys.modules, name, mod)


class FakeSM:
    def __init__(self):
        self.defs, self.requests, self.library_got = [], [], []
        self.ids = iter(range(100, 200))
        self.hSimConnect = object()
        sm = self

        class Dll:
            def AddToDataDefinition(self, h, def_id, var, units, dtype, eps, datum):
                sm.defs.append((def_id, var, units, int(dtype)))

            def RequestDataOnSimObjectType(self, h, req, def_id, radius, obj_type):
                sm.requests.append((req, int(obj_type), radius))

        self.dll = Dll()

    def new_def_id(self):
        return types.SimpleNamespace(value=next(self.ids))

    new_request_id = new_def_id

    def handle_simobject_event(self, obj):  # the library's own handler
        self.library_got.append(obj.dwRequestID)

    def deliver(self, request_id, object_id, data=b""):
        """What the dispatch thread does with one SIMOBJECT_DATA_BYTYPE message."""
        msg = RECV(dwRequestID=request_id, dwObjectID=object_id, dwSize=RECV.dwData.offset + len(data))
        ctypes.memmove(ctypes.addressof(msg) + RECV.dwData.offset, data, len(data))
        self.handle_simobject_event(msg)


def test_traffic_requests_and_responses(fake_library):
    sm = FakeSM()
    tr = MSFSTraffic(sm)
    # One definition: the float vars with units, then the strings without.
    assert [d[1] for d in sm.defs] == [v for _, v, _ in msfs_traffic.FLOAT_VARS] + [v for _, v, *_ in msfs_traffic.STRING_VARS]
    assert all(d[0] == tr.def_id for d in sm.defs) and sm.defs[0][2] == b"Degrees" and sm.defs[-1][2] is None

    assert tr.poll() == []  # nothing has arrived yet; sends the first requests
    user_req, ac_req, heli_req = (tr.requests[k][0] for k in ("user", "aircraft", "helicopter"))
    assert sm.requests == [(user_req, 0, 0), (ac_req, 2, msfs_traffic.RADIUS_M), (heli_req, 3, msfs_traffic.RADIUS_M)]

    sm.deliver(user_req, 1, record())  # the user's own aircraft is object 1...
    sm.deliver(ac_req, 1, record())  # ...and also comes back in the by-type list
    sm.deliver(ac_req, 42, record(atc_id=b"SKY123"))
    sm.deliver(heli_req, 43, record(atc_id=b"N911H"))
    sm.deliver(ac_req, 44, record()[:20])  # truncated message: ignored
    sm.deliver(999, 5)  # someone else's request: passed on to the library
    assert sm.library_got == [999]

    found = tr.poll()
    assert sorted(a.callsign for a in found) == ["N911H", "SKY123"]
    assert len(sm.requests) == 6  # and the next round was requested
    assert tr.poll() == []  # nothing new arrived since
