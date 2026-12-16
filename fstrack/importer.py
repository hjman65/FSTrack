"""Bring flights logged by other trackers (Volanta, Little Navmap, SimToolkitPro, a spreadsheet...)
into the logbook.

Trackers export CSV or JSON with their own column names, so columns are recognised by what
they're usually called rather than by any one tracker's layout: "Departure", "Origin", "From",
"dep_icao" all mean the departure airport. Times without a time zone are taken as UTC, which is
what trackers write. parse() reads a file into flights without saving anything, so the page can
show what it found first; Importer.save() then adds the ones not already in the logbook.
"""

from __future__ import annotations

import csv
import io
import json
import re
from datetime import datetime, timezone

from .hangar import clean_reg, clean_type
from .models import haversine_nm

MAX_ROWS = 20000
SAME_FLIGHT_S = 15 * 60  # an existing flight between the same airports starting this close is the same one

# What each column is usually called (lower case, letters and digits only).
COLUMNS = {
    "dep": ["departure", "dep", "origin", "from", "departureicao", "depicao", "departureairport", "originicao",
            "depairport", "departureident", "fromicao", "orig", "departureicaocode", "fromairport"],
    "arr": ["arrival", "arr", "destination", "dest", "to", "arrivalicao", "arricao", "destinationicao",
            "arrivalairport", "destinationairport", "desticao", "arrivalident", "toicao", "toairport"],
    "aircraft": ["aircrafttype", "aircrafticao", "actype", "type", "icaotype", "aircraft", "equipment",
                 "aircraftmodel", "model", "aircrafttypeicao", "typecode"],
    "registration": ["registration", "reg", "tail", "tailnumber", "aircraftregistration", "atcid", "tailno"],
    "callsign": ["callsign", "flightnumber", "flightno", "flightnum", "flight", "atccallsign"],
    "start": ["blockoff", "offblock", "offblocktime", "blockofftime", "out", "outtime", "start", "started",
              "starttime", "startdate", "departuretime", "deptime", "actualdeparture", "departuredatetime",
              "realtimedeparture", "simulationtimedeparture", "takeofftime", "takeoff", "begin", "departed",
              "departureutc", "datetime", "timestamp", "createdat"],
    "end": ["blockon", "onblock", "onblocktime", "blockontime", "in", "intime", "end", "ended", "endtime",
            "enddate", "arrivaltime", "arrtime", "actualarrival", "arrivaldatetime", "realtimearrival",
            "simulationtimearrival", "landingtime", "landed", "finish", "arrived", "arrivalutc"],
    "date": ["date", "flightdate", "day"],
    "duration": ["blocktime", "duration", "flighttime", "totaltime", "flightduration", "airtime",
                 "durationminutes", "durationseconds", "flighttimeminutes", "hours", "flighthours"],
    "distance": ["distancenm", "distance", "dist", "nm", "flowndistance", "distanceflown", "routedistance",
                 "greatcircledistance", "totaldistance"],
    "landing": ["landingrate", "touchdownrate", "landingvs", "landingfpm", "touchdownvs", "touchdownfpm",
                "verticalspeedattouchdown", "landingverticalspeed", "fpm", "landing"],
    "sim": ["simulator", "sim", "platform", "flightsim"],
    "notes": ["notes", "remarks", "comment", "comments", "description"],
}
TIME_FORMATS = ("%Y-%m-%dT%H:%M:%S.%f%z", "%Y-%m-%dT%H:%M:%S%z", "%Y-%m-%dT%H:%M%z", "%Y-%m-%d %H:%M:%S.%f%z",
                "%Y-%m-%d %H:%M:%S%z", "%Y-%m-%dT%H:%M:%S.%f", "%Y-%m-%dT%H:%M:%S", "%Y-%m-%dT%H:%M",
                "%Y-%m-%d %H:%M:%S.%f", "%Y-%m-%d %H:%M:%S", "%Y-%m-%d %H:%M", "%Y/%m/%d %H:%M:%S", "%Y/%m/%d %H:%M",
                "%d.%m.%Y %H:%M:%S", "%d.%m.%Y %H:%M", "%Y-%m-%d", "%Y/%m/%d", "%d.%m.%Y")
SIMS = {"msfs": "msfs", "msfs2020": "msfs", "msfs2024": "msfs", "fs2020": "msfs", "fs2024": "msfs",
        "microsoftflightsimulator": "msfs", "xplane": "xplane", "xp": "xplane", "xp11": "xplane", "xp12": "xplane",
        "xplane11": "xplane", "xplane12": "xplane", "p3d": "p3d", "prepar3d": "p3d", "fsx": "fsx"}


class ImportFileError(ValueError):
    """The file couldn't be read as flights."""


def _key(name: str) -> str:
    return re.sub(r"[^a-z0-9]", "", str(name).lower())


def _flatten(obj: dict, prefix: str = "") -> dict:
    """{"departure": {"icao": "KSEA"}} -> {"departureicao": "KSEA", ...}, so nested JSON matches too."""
    out = {}
    for k, v in obj.items():
        key = prefix + _key(k)
        if isinstance(v, dict):
            out.update(_flatten(v, key))
            out.setdefault(key, v.get("icao") or v.get("ident") or v.get("code") or "")
        elif not isinstance(v, list):
            out[key] = v
    return out


def _rows(text: str) -> list[dict]:
    text = text.lstrip("﻿")
    stripped = text.lstrip()
    if stripped.startswith(("[", "{")):
        try:
            data = json.loads(stripped)
        except ValueError as exc:
            raise ImportFileError(f"This JSON file couldn't be read: {exc}") from exc
        if isinstance(data, dict):  # {"flights": [...]} or {"data": [...]}
            data = next((v for v in data.values() if isinstance(v, list)), [data])
        return [_flatten(r) for r in data if isinstance(r, dict)][:MAX_ROWS]
    sample = text[:5000]
    try:
        dialect = csv.Sniffer().sniff(sample, delimiters=",;\t|")
    except csv.Error:
        dialect = csv.excel
    reader = csv.DictReader(io.StringIO(text), dialect=dialect)
    if not reader.fieldnames or len(reader.fieldnames) < 2:
        raise ImportFileError("This doesn't look like a CSV or JSON export: no columns found.")
    return [{_key(k): v for k, v in r.items() if k is not None} for _, r in zip(range(MAX_ROWS), reader)]


def _columns(rows: list[dict]) -> dict[str, str]:
    """Which column holds what: {"dep": "origin", ...}, from the first names that are present."""
    present = {k for r in rows[:50] for k, v in r.items() if v not in (None, "")}
    found: dict[str, str] = {}
    used: set[str] = set()
    for field, names in COLUMNS.items():
        col = next((n for n in names if n in present and n not in used), None)
        if col:
            found[field] = col
            used.add(col)
    return found


def _time(v) -> float | None:
    if v in (None, ""):
        return None
    if isinstance(v, (int, float)) or re.fullmatch(r"\d{9,13}(\.\d+)?", str(v).strip()):
        x = float(v)
        return x / 1000 if x > 1e11 else x if x > 1e8 else None
    s = str(v).strip().replace("Z", "+0000").replace("UTC", "").strip()
    s = re.sub(r"([+-]\d{2}):(\d{2})$", r"\1\2", s)
    for fmt in TIME_FORMATS:
        try:
            d = datetime.strptime(s, fmt)
        except ValueError:
            continue
        return (d if d.tzinfo else d.replace(tzinfo=timezone.utc)).timestamp()
    return None


def _duration(v, col: str) -> float | None:
    """Seconds, from "1:23", "01:23:00", "1h 23m", or a number (unit from the column name, else guessed)."""
    if v in (None, ""):
        return None
    s = str(v).strip().lower()
    m = re.fullmatch(r"(\d+):(\d{1,2})(?::(\d{1,2}))?", s)
    if m:
        return int(m[1]) * 3600 + int(m[2]) * 60 + int(m[3] or 0)
    m = re.fullmatch(r"(?:(\d+)\s*h(?:ours?|rs?)?)?\s*(?:(\d+)\s*m(?:in(?:utes?)?)?)?", s)
    if m and (m[1] or m[2]):
        return int(m[1] or 0) * 3600 + int(m[2] or 0) * 60
    try:
        x = float(s.replace(",", "."))
    except ValueError:
        return None
    if "second" in col:
        return x
    if "minute" in col:
        return x * 60
    if "hour" in col:
        return x * 3600
    return x if x >= 1000 else x * 3600 if x < 24 and not x.is_integer() else x * 60


def _number(v) -> float | None:
    if v in (None, ""):
        return None
    m = re.search(r"-?\d+(?:[.,]\d+)?", str(v))
    return float(m[0].replace(",", ".")) if m else None


def _ident(v) -> str:
    s = str(v or "").strip().upper()
    m = re.match(r"^([A-Z0-9]{3,4})\b", s)  # "KSEA - Seattle Tacoma" -> KSEA
    return m[1] if m else ""


def parse(text: str, airports=None, source: str = "") -> dict:
    """The flights in an export, ready to save (nothing is saved here), the columns used, and how
    many rows were left out."""
    rows = _rows(text)
    if not rows:
        raise ImportFileError("No flights found in this file.")
    cols = _columns(rows)
    if "dep" not in cols and "arr" not in cols:
        raise ImportFileError("No departure or arrival column found. Which columns does the file have? "
                           + ", ".join(sorted(rows[0])[:20]))
    flights, skipped = [], 0
    for r in rows:
        get = lambda f: r.get(cols[f]) if f in cols else None  # noqa: E731
        dep, arr = _ident(get("dep")), _ident(get("arr"))
        start, end = _time(get("start")), _time(get("end"))
        dur = _duration(get("duration"), cols.get("duration", ""))
        if start is None and get("date") not in (None, ""):
            start = _time(get("date"))
        if start is None and end is not None and dur:
            start = end - dur
        if end is None and start is not None and dur:
            end = start + dur
        if not (dep or arr) or start is None:
            skipped += 1
            continue
        if end is not None and not (0 < end - start < 36 * 3600):
            end = None
        f = {
            "status": "complete" if dep and arr and end else "incomplete",
            "sim": SIMS.get(_key(get("sim") or ""), "imported"),
            "aircraft": str(get("aircraft") or "").strip()[:64] or None,
            "registration": str(get("registration") or "").strip().upper()[:12] or None,
            "callsign": str(get("callsign") or "").strip().upper()[:16] or None,
            "dep_ident": dep or None, "arr_ident": arr or None,
            "block_off": start, "block_on": end,
            "distance_nm": _number(get("distance")),
            "landing_vs_fpm": None, "landings": 0, "max_alt_ft": None,
            "notes": " · ".join(filter(None, [f"Imported from {source}" if source else "Imported",
                                               str(get("notes") or "").strip()[:500]])),
        }
        rate = _number(get("landing"))
        if rate is not None and 0 < abs(rate) < 3000:
            f["landing_vs_fpm"] = -abs(round(rate))  # trackers write it as a positive rate of descent too
        if f["status"] == "complete":
            f["landings"] = 1
        for side in ("dep", "arr"):
            a = airports.get(f[f"{side}_ident"]) if airports is not None and f[f"{side}_ident"] else None
            if a:
                f[f"{side}_name"], f[f"{side}_lat"], f[f"{side}_lon"] = a.name, a.lat, a.lon
        if f["distance_nm"] is None and f.get("dep_lat") is not None and f.get("arr_lat") is not None:
            f["distance_nm"] = round(haversine_nm(f["dep_lat"], f["dep_lon"], f["arr_lat"], f["arr_lon"]), 1)
        flights.append(f)
    return {"flights": flights, "columns": cols, "skipped": skipped}


def aircraft_in(flights: list[dict], hangar) -> list[dict]:
    """The different aircraft in a file as it names them, most flights first, each with the one in the
    hangar it looks like (auto)."""
    known, count = hangar.list(), {}
    for f in flights:
        key = (f["aircraft"] or "", f["registration"] or "")
        count[key] = count.get(key, 0) + 1
    out = []
    for (a, r), n in sorted(count.items(), key=lambda x: -x[1]):
        to = hangar.detect(a, r, known)
        out.append({"aircraft": a, "registration": r, "flights": n, "auto": {"aircraft": to[0], "registration": to[1]}})
    return out


def assign_aircraft(flights: list[dict], choices, hangar) -> None:
    """Put each flight in the aircraft picked for the one its file names, or the detected one.
    choices: [{"aircraft", "registration", "to": {"aircraft", "registration"} or None (detect), "auto":
    True when "to" is what the page detected, which needn't be in the hangar yet}]."""
    known = hangar.list()
    keys = {(x["aircraft"], x["registration"]) for x in known}
    picked = {}
    for c in choices if isinstance(choices, list) else []:
        to = c.get("to") if isinstance(c, dict) else None
        if not isinstance(to, dict):
            continue
        key = (str(to.get("aircraft") or ""), str(to.get("registration") or ""))
        if c.get("auto"):
            key = (clean_type(key[0]), clean_reg(key[1]))
        elif key not in keys:
            raise ImportFileError("An aircraft you picked isn't in your hangar any more. Pick again.")
        picked[str(c.get("aircraft") or ""), str(c.get("registration") or "")] = key
    for f in flights:
        src = (f["aircraft"] or "", f["registration"] or "")
        if src not in picked:
            picked[src] = hangar.detect(*src, known)
        f["aircraft"], f["registration"] = (v or None for v in picked[src])


def already_logged(flight: dict, existing: list[dict]) -> bool:
    for e in existing:
        t = e.get("block_off") or e.get("takeoff")
        if (t and e.get("dep_ident") == flight["dep_ident"] and e.get("arr_ident") == flight["arr_ident"]
                and abs(t - flight["block_off"]) <= SAME_FLIGHT_S):
            return True
    return False


def save(flights: list[dict], logbook, only_complete: bool = False) -> dict:
    """Add the flights not already in the logbook. Returns how many were added and passed over."""
    existing = logbook.list_flights(limit=1_000_000)
    added = dup = dropped = 0
    for f in flights:
        if only_complete and f["status"] != "complete":
            dropped += 1
        elif already_logged(f, existing):
            dup += 1
        else:
            logbook.create_flight(**f)
            existing.append(f)
            added += 1
    return {"added": added, "duplicates": dup, "not_complete": dropped}
