"""Fetch and parse the latest SimBrief OFP (operational flight plan).

API: https://www.simbrief.com/api/xml.fetcher.php?username=<name>&json=1
     (or userid=<pilot id>). Every value in the JSON is a string; some blocks
     are missing for some flights, so everything here is parsed defensively.
"""

from __future__ import annotations

import json
import urllib.error
import urllib.parse
import urllib.request

from . import __version__
from .models import LB_PER_KG, haversine_nm

API_URL = "https://www.simbrief.com/api/xml.fetcher.php"
DISPATCH_URL = "https://www.simbrief.com/system/dispatch.php"


class SimBriefError(Exception):
    pass


def fetch_ofp(user: str, timeout: float = 20.0) -> dict:
    """Return the raw OFP JSON for a SimBrief username or numeric Pilot ID."""
    user = user.strip()
    if not user:
        raise SimBriefError("Enter your SimBrief username or Pilot ID in Settings first.")
    key = "userid" if user.isdigit() else "username"
    url = f"{API_URL}?{urllib.parse.urlencode({key: user, 'json': 1})}"
    req = urllib.request.Request(url, headers={"User-Agent": f"FSTrack/{__version__}"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:  # noqa: S310 - fixed https URL
            return json.load(r)
    except urllib.error.HTTPError as exc:
        # SimBrief answers 400 with {"fetch": {"status": "Error: Unknown UserID"}}.
        try:
            status = json.load(exc).get("fetch", {}).get("status")
        except Exception:  # noqa: BLE001
            status = None
        raise SimBriefError(status or f"SimBrief returned HTTP {exc.code}") from exc
    except (urllib.error.URLError, TimeoutError, OSError) as exc:
        raise SimBriefError(f"Couldn't reach SimBrief: {exc}") from exc
    except json.JSONDecodeError as exc:
        raise SimBriefError("SimBrief sent a response FSTrack couldn't read.") from exc


# ------------------------------------------------------------------ parsing
def _d(obj, key) -> dict:
    v = obj.get(key) if isinstance(obj, dict) else None
    return v if isinstance(v, dict) else {}


def _s(obj, key) -> str | None:
    v = obj.get(key) if isinstance(obj, dict) else None
    if isinstance(v, (str, int, float)) and str(v).strip() != "":
        return str(v).strip()
    return None


def _f(obj, key) -> float | None:
    v = _s(obj, key)
    try:
        return float(v) if v is not None else None
    except ValueError:
        return None


def _list(v) -> list:
    if isinstance(v, list):
        return v
    return [v] if isinstance(v, dict) else []


def _airport(a: dict) -> dict | None:
    icao = _s(a, "icao_code")
    if not icao:
        return None
    return {
        "icao": icao,
        "iata": _s(a, "iata_code"),
        "name": _s(a, "name"),
        "lat": _f(a, "pos_lat"),
        "lon": _f(a, "pos_long"),
        "elev_ft": _f(a, "elevation"),
        "plan_rwy": _s(a, "plan_rwy"),
        "metar": _s(a, "metar"),
    }


def _utc_offset(*values: float | None) -> float | None:
    """The first usable offset from UTC, in hours."""
    return next((v for v in values if v is not None and -12 <= v <= 14), None)


def parse_ofp(raw: dict) -> dict:
    """Turn SimBrief's JSON into FSTrack's plan summary (weights in kg)."""
    params, general = _d(raw, "params"), _d(raw, "general")
    origin, dest = _airport(_d(raw, "origin")), _airport(_d(raw, "destination"))
    if not origin or not dest:
        raise SimBriefError("This SimBrief flight plan has no origin or destination.")
    units = (_s(params, "units") or "kgs").lower()
    to_kg = (1 / LB_PER_KG) if units.startswith("lb") else 1.0

    def kg(block: dict, key: str) -> float | None:
        v = _f(block, key)
        return round(v * to_kg, 1) if v is not None else None

    fuel, times, aircraft, atc = _d(raw, "fuel"), _d(raw, "times"), _d(raw, "aircraft"), _d(raw, "atc")
    airline, number = _s(general, "icao_airline") or "", _s(general, "flight_number") or ""

    fixes = []
    for fx in _list(_d(raw, "navlog").get("fix")):
        lat, lon = _f(fx, "pos_lat"), _f(fx, "pos_long")
        if lat is None or lon is None:
            continue
        fixes.append({
            "ident": _s(fx, "ident") or "",
            "name": _s(fx, "name"),
            "type": _s(fx, "type"),
            "lat": lat,
            "lon": lon,
            "alt_ft": _f(fx, "altitude_feet"),
            "stage": _s(fx, "stage"),
            "via": _s(fx, "via_airway"),
        })
    # The navlog starts after the origin: put it in so the route begins at the runway.
    if origin["lat"] is not None and (not fixes or fixes[0]["ident"] != origin["icao"]):
        fixes.insert(0, {"ident": origin["icao"], "name": origin["name"], "type": "apt",
                         "lat": origin["lat"], "lon": origin["lon"], "alt_ft": origin["elev_ft"],
                         "stage": "CLB", "via": None})
    if dest["lat"] is not None and fixes[-1]["ident"] != dest["icao"]:
        fixes.append({"ident": dest["icao"], "name": dest["name"], "type": "apt",
                      "lat": dest["lat"], "lon": dest["lon"], "alt_ft": dest["elev_ft"],
                      "stage": "DSC", "via": None})
    cum = 0.0
    for i, fx in enumerate(fixes):
        if i:
            cum += haversine_nm(fixes[i - 1]["lat"], fixes[i - 1]["lon"], fx["lat"], fx["lon"])
        fx["cum_nm"] = round(cum, 2)

    files = _d(raw, "files")
    pdf = _d(files, "pdf").get("link")
    est_block = _f(times, "est_block")
    est_air = _f(times, "est_time_enroute")
    return {
        "ofp_id": _s(params, "request_id") or _s(params, "time_generated") or "",
        "generated": _f(params, "time_generated"),
        "callsign": _s(atc, "callsign") or (airline + number) or None,
        "flight_number": (airline + number) or None,
        "aircraft_icao": _s(aircraft, "icaocode") or _s(aircraft, "icao_code"),
        "aircraft_name": _s(aircraft, "name"),
        "registration": _s(aircraft, "reg"),
        "origin": origin,
        "destination": dest,
        "alternate": _airport(_d(raw, "alternate")),
        "route": _s(general, "route"),
        "initial_alt_ft": _f(general, "initial_altitude"),
        "cost_index": _s(general, "costindex"),
        "route_distance_nm": _f(general, "route_distance"),
        "est_block_s": est_block,
        "est_air_s": est_air,
        "sched_out": _f(times, "sched_out"),
        "sched_in": _f(times, "sched_in"),
        "dest_utc_offset_h": _utc_offset(_f(times, "dest_timezone"), _f(_d(raw, "destination"), "timezone")),
        "taxi_out_s": _f(times, "taxi_out"),
        "taxi_in_s": _f(times, "taxi_in"),
        "units": "lb" if units.startswith("lb") else "kg",
        "fuel_kg": {
            "block": kg(fuel, "plan_ramp"),
            "taxi": kg(fuel, "taxi"),
            "burn": kg(fuel, "enroute_burn"),
            "reserve": kg(fuel, "reserve"),
            "landing": kg(fuel, "plan_landing"),
        },
        "pdf_url": (files.get("directory", "") + pdf) if isinstance(pdf, str) and pdf else None,
        "fixes": fixes,
    }


def ofp_html(raw: dict) -> str | None:
    html = _d(raw, "text").get("plan_html")
    return html if isinstance(html, str) and html.strip() else None


def dispatch_url(origin: str | None = None, aircraft: str | None = None, dest: str | None = None) -> str:
    """SimBrief's flight planner, pre-filled where we can."""
    q = {k: v for k, v in (("orig", origin), ("dest", dest), ("type", aircraft)) if v}
    return DISPATCH_URL + ("?" + urllib.parse.urlencode(q) if q else "")
