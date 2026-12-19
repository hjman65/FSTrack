"""SayIntentions.AI (AI air traffic control) alongside FSTrack.

While a SayIntentions flight is running, its client on this PC serves the flight's details at
http://localhost:43117/flightJSON (also written to %LOCALAPPDATA%\\SayIntentionsAI\\flight.json):
callsign, filed route, SID and STAR, runways, the gate ATC assigned, takeoff and landing
clearances. That's free and needs nothing set up.

The radio transcript (what you said and what ATC said back) comes from SayIntentions' online API
(SAPI), which needs a developer key besides your own account key. A personal developer key, from
the "Developer Key" page of the SayIntentions pilot portal, works with your own account: paste it in
Settings. Your account key is read from the flight file and only ever sent to SayIntentions.

On the phone without a PC there's no flight file. There both keys are typed in Settings, and only an
airport's ATIS and frequencies are looked up, which needs no flight.

Nothing here leaves this PC except those calls to SayIntentions: the flight file also holds your
email and account key, and neither is passed on to the page.
"""

from __future__ import annotations

import json
import logging
import os
import re
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

from .acars import CALLSIGN

log = logging.getLogger(__name__)

LOCAL_URL = "http://localhost:43117/flightJSON"
SAPI_URL = "https://apipri.sayintentions.ai/sapi/"
FLIGHT_EVERY_S = 4.0  # the client updates the file every 3-30 s
FILE_OLD_S = 180.0
COMMS_EVERY_S = 8.0
SQUAWK_EVERY_S = 15.0
WX_EVERY_S = 120.0  # ATIS and airport frequencies
ONE_CALL_S = 1.2  # between the two calls an airport takes
AIRSPACE_EVERY_S = 60.0  # the frequencies where you are (SayIntentions allows one call a second)
ACARS_MAX = 128
MAX_COMMS = 200
PHONETIC = {"ALFA", "ALPHA", "BRAVO", "CHARLIE", "DELTA", "ECHO", "FOXTROT", "GOLF", "HOTEL", "INDIA", "JULIET", "JULIETT",
            "KILO", "LIMA", "MIKE", "NOVEMBER", "OSCAR", "PAPA", "QUEBEC", "ROMEO", "SIERRA", "TANGO", "UNIFORM",
            "VICTOR", "WHISKEY", "WHISKY", "XRAY", "YANKEE", "ZULU"}
# The parts of the flight file shown in FSTrack (never the email or the account key).
CURRENT = {"flight_origin": "origin", "flight_destination": "destination", "flight_plan_route": "route",
           "flight_plan_sid": "sid", "flight_plan_star": "star", "flight_plan_departing_runway": "dep_runway",
           "flight_plan_arriving_runway": "arr_runway", "assigned_gate": "gate", "assigned_gate_lat": "gate_lat",
           "assigned_gate_lon": "gate_lon"}
TOP = {"callsign": "callsign", "callsign_icao": "callsign_icao", "cleared_for_takeoff": "cleared_for_takeoff",
       "cleared_for_landing": "cleared_for_landing", "current_airport": "current_airport", "runway": "runway",
       "pattern_direction": "pattern_direction", "atis_airports": "atis_airports"}


def _get_json(url: str, headers: dict | None = None, timeout: float = 4.0):
    req = urllib.request.Request(url, headers={"User-Agent": "FSTrack", **(headers or {})})
    with urllib.request.urlopen(req, timeout=timeout) as r:  # noqa: S310 - fixed URLs above
        return json.loads(r.read().decode("utf-8") or "{}")


def _flight_file() -> Path | None:
    base = os.environ.get("LOCALAPPDATA")
    return Path(base) / "SayIntentionsAI" / "flight.json" if base else None


def _clean(v):
    return None if v in (None, "", "null") else v


class SayIntentions:
    def __init__(self, dev_key=lambda: "", get_json=_get_json, read_file=None, clock=time.time,
                 position=lambda: None, airport=lambda code: None, account_key=None):
        self._dev_key = dev_key  # returns the developer key from Settings ("" for none)
        self._account_key = account_key  # returns the account key from Settings, where there's no flight file
        self._get = get_json
        self._read_file = read_file or self._read_flight_file
        self._clock = clock
        self._lock = threading.Lock()
        self._flight: dict | None = None
        self._api_key = ""
        self._last_key = ""  # kept after a flight ends, so airports can still be looked up
        self._flight_id = None
        self._flight_at = float("-inf")
        self._comms: list[dict] = []
        self._comms_at = float("-inf")
        self._comms_error: str | None = None
        self._squawk: dict | None = None
        self._squawk_at = float("-inf")
        self._position = position  # () -> (lat, lon, alt_ft) of your aircraft, or None
        self._airport = airport  # ICAO -> (lat, lon) or None, to place airports on the map
        self._wx: dict = {}
        self._wx_key = ""
        self._wx_at = float("-inf")
        self._airspace: dict | None = None
        self._airspace_at = float("-inf")
        self._looked_up: dict[str, tuple[float, dict]] = {}  # airports clicked on the map: code -> (when, what)

    @staticmethod
    def _read_flight_file() -> dict | None:
        path = _flight_file()
        try:
            if path and time.time() - path.stat().st_mtime > FILE_OLD_S:
                return None  # left behind by a flight that's over
            return json.loads(path.read_text(encoding="utf-8")) if path else None
        except (OSError, ValueError):
            return None

    def _load_flight(self) -> None:
        try:
            raw = self._get(LOCAL_URL, timeout=1.5)
        except Exception:  # noqa: BLE001 - the client isn't running (or is older): try the file
            raw = self._read_file()
        d = (raw or {}).get("flight_details") if isinstance(raw, dict) else None
        if not isinstance(d, dict) or not d:
            self._flight, self._api_key = None, ""
            return
        cur = d.get("current_flight") if isinstance(d.get("current_flight"), dict) else d
        out = {name: _clean(cur.get(k)) for k, name in CURRENT.items()}
        out |= {name: _clean(d.get(k)) for k, name in TOP.items()}
        for k in ("gate_lat", "gate_lon"):
            try:
                out[k] = float(out[k]) if out[k] is not None else None
            except (TypeError, ValueError):
                out[k] = None
        fid = d.get("flight_id")
        if fid != self._flight_id:  # a new SayIntentions flight: a fresh transcript
            self._flight_id, self._comms, self._comms_at, self._squawk = fid, [], float("-inf"), None
        self._flight, self._api_key = out, str(d.get("api_key") or "")
        self._last_key = self._api_key or self._last_key

    def _sapi(self, name: str, **params):
        q = urllib.parse.urlencode({"api_key": self._api_key or self._last_key, **params})
        return self._get(f"{SAPI_URL}{name}?{q}", headers={"X-Developer-Key": self._dev_key()}, timeout=6.0)

    def _load_comms(self) -> None:
        since = self._comms[-1]["id"] if self._comms else None
        try:
            data = self._sapi("getCommsHistory", **({"since_id": since} if since is not None else {}))
        except urllib.error.HTTPError as exc:
            self._comms_error = ("SayIntentions refused the developer key: check it in Settings"
                                 if exc.code in (401, 403) else f"SayIntentions answered with an error ({exc.code})")
            return
        except Exception:  # noqa: BLE001 - offline, or SayIntentions is down
            self._comms_error = "SayIntentions didn't answer"
            return
        if isinstance(data, dict) and data.get("error"):
            self._comms_error = str(data["error"])[:200]
            return
        self._comms_error = None
        have = {c["id"] for c in self._comms}
        for c in (data or {}).get("comm_history") or []:
            if not isinstance(c, dict) or c.get("id") in have:
                continue
            self._comms.append({
                "id": c.get("id"), "t": c.get("stamp_zulu"), "station": c.get("station_name") or c.get("ident") or "",
                "freq": c.get("frequency"), "acars": bool(c.get("is_acars")),
                # In SayIntentions' terms the "incoming" message is yours and the "outgoing" one ATC's.
                "pilot": c.get("incoming_message_english") or c.get("incoming_message") or "",
                "atc": c.get("outgoing_message_english") or c.get("outgoing_message") or "",
            })
        self._comms.sort(key=lambda c: (c["id"] is None, c["id"] or 0))
        del self._comms[:-MAX_COMMS]

    def _load_squawk(self) -> None:
        try:
            d = self._sapi("getTransponder")
        except Exception:  # noqa: BLE001
            return
        if isinstance(d, dict) and not d.get("error"):
            self._squawk = {"code": d.get("code"), "assigned": d.get("assigned_code"), "mode": d.get("mode"),
                            "matches": d.get("matches_assigned")}

    def _airports(self) -> list[str]:
        f = self._flight or {}
        codes = [f.get("origin"), f.get("destination"), f.get("current_airport")]
        return list(dict.fromkeys(str(c).strip().upper() for c in codes if c and len(str(c).strip()) in (3, 4)))

    def _load_wx(self) -> None:
        codes = self._airports()
        if not codes:
            self._wx = {}
            return
        try:
            d = self._sapi("getWX", icao=",".join(codes), with_comms=1)
        except Exception:  # noqa: BLE001 - keep what we had
            return
        if not isinstance(d, dict) or d.get("error"):
            return
        self._wx = self._parse_wx(d)

    def _parse_wx(self, d: dict) -> dict:
        out: dict = {}
        for a in d.get("airports") or []:
            code = str(a.get("airport") or "").upper()
            if not code:
                continue
            pos = self._airport(code)
            out[code] = {"atis": a.get("atis") or "", "metar": a.get("metar") or "", "taf": a.get("taf") or "",
                         "active_runway": a.get("active_runway") or "", "wind_dir": a.get("wind_direction"),
                         "wind_kt": a.get("wind_speed"), "lat": pos[0] if pos else None, "lon": pos[1] if pos else None,
                         "comms": []}
        for c in d.get("comms") or []:
            code = str(c.get("airport") or "").upper()
            if code in out and c.get("freq"):
                out[code]["comms"].append({"type": c.get("type") or "", "freq": str(c.get("freq")), "callsign": c.get("callsign") or ""})
        return out

    def airport(self, code: str) -> dict:
        """One airport's ATIS and frequencies, any airport in the world (clicked on the map).
        `problem` says why there's nothing: "key" (no developer key), "account" (no account key, where
        it's typed in), "flight" (your account isn't
        known until a SayIntentions flight has run), or a message. `more` says to ask again in a
        moment, for which runway or altitudes each frequency is for."""
        code = str(code or "").strip().upper()
        if not re.fullmatch(r"[A-Z0-9]{3,4}", code):
            raise ValueError("Not an airport code.")
        empty = {"code": code, "problem": None, "atis": "", "metar": "", "active_runway": "", "comms": [], "more": False}
        with self._lock:
            now = self._clock()
            if not self._dev_key():
                return {**empty, "problem": "key"}
            if self._account_key is not None:
                self._last_key = self._account_key()
                if not self._last_key:
                    return {**empty, "problem": "account"}
            else:
                self._refresh_flight(now)
            if not self._last_key:
                return {**empty, "problem": "flight"}
            at, known = self._looked_up.get(code, (float("-inf"), None))
            if known is not None and now - at < WX_EVERY_S:
                if known["more"] and now - at >= ONE_CALL_S:
                    known = {**known, "more": False, "comms": self._explain(code, known["comms"])}
                    self._looked_up[code] = (at, known)
                return known
            try:
                d = self._sapi("getWX", icao=code, with_comms=1)
            except urllib.error.HTTPError as exc:
                keys = "the developer key: check it" if self._account_key is None else "your keys: check them"
                return {**empty, "problem": f"SayIntentions refused {keys} in Settings."
                        if exc.code in (401, 403) else f"SayIntentions answered with an error ({exc.code})."}
            except Exception:  # noqa: BLE001 - offline, or SayIntentions is down
                return {**empty, "problem": "SayIntentions didn't answer. Try again in a moment."}
            if not isinstance(d, dict) or d.get("error"):
                return {**empty, "problem": str(d.get("error"))[:200] if isinstance(d, dict) else "SayIntentions didn't answer."}
            out = {**empty, **self._parse_wx(d).get(code, {}), "more": self._airport(code) is not None}
            if len(self._looked_up) > 200:
                self._looked_up.clear()
            self._looked_up[code] = (now, out)
            return out

    def _explain(self, code: str, comms: list[dict]) -> list[dict]:
        """The airport's frequencies with the runway ("sector"), altitudes ("lo", "hi") and the name
        to call that SayIntentions gives for each one over the airport, plus the center above it."""
        pos = self._airport(code)
        try:
            d = self._sapi("getAirSpaceFrequencies", lat=round(pos[0], 3), lon=round(pos[1], 3))
            found = [f for f in d.get("frequencies") or [] if isinstance(f, dict)]
        except Exception:  # noqa: BLE001 - the list does without
            return comms

        def mhz(v) -> float | None:
            try:
                return round(float(v), 3)
            except (TypeError, ValueError):
                return None

        out = [dict(c) for c in comms]
        for f in found:
            freq = mhz(f.get("frequency"))
            if freq is None:
                continue
            extra = {"lo": f.get("min_altitude_ft"), "hi": f.get("max_altitude_ft"), "sector": f.get("sector") or "",
                     "name": f.get("callsign") or ""}
            same = [c for c in out if mhz(c["freq"]) == freq]
            for c in same:
                if "name" not in c:
                    c.update(extra)
            if not same and (f.get("airport") == code or (out and f.get("type") == "CENTER")):
                out.append({"type": f.get("type") or "", "freq": str(f["frequency"]), "callsign": extra["name"], **extra})
        return out

    def _load_airspace(self) -> None:
        pos = self._position()
        if not pos:
            return
        lat, lon, alt = pos
        try:
            d = self._sapi("getAirSpaceFrequencies", lat=round(lat, 3), lon=round(lon, 3))
        except Exception:  # noqa: BLE001
            return
        if not isinstance(d, dict) or d.get("error"):
            return
        freqs = []
        for f in d.get("frequencies") or []:
            lo, hi = f.get("min_altitude_ft"), f.get("max_altitude_ft")
            freqs.append({"type": f.get("type") or "", "callsign": f.get("callsign") or "", "freq": str(f.get("frequency") or ""),
                          "airport": f.get("airport") or "", "distance_nm": f.get("distance_nm"),
                          # the one for your altitude now (centre and approach are split by altitude)
                          "here": (lo is None or alt >= lo) and (hi is None or alt <= hi)})
        airspace = [{"type": a.get("type"), "name": a.get("name"), "class": a.get("class")} for a in d.get("airspace") or []]
        self._airspace = {"frequencies": freqs[:30], "airspace": airspace[:6]}

    def send_acars(self, text: str, kind: str = "telex") -> dict:
        """Send SayIntentions ATC an ACARS message (a datalink request: a clearance, a frequency...)."""
        text = " ".join(str(text or "").split())[:ACARS_MAX]
        if not text:
            raise ValueError("The message is empty.")
        with self._lock:
            if not (self._dev_key() and self._api_key):
                raise ValueError("SayIntentions isn't connected: start a SayIntentions flight and add your developer key in Settings.")
            self._sapi("sayAs", channel="ACARS_IN", message=text, message_type="cpdlc" if kind == "cpdlc" else "telex")
            self._comms_at = float("-inf")  # pick up the answer soon
        return {"sent": text}

    def accept_handoff(self) -> dict:
        """WILCO to the last CPDLC frequency change: SayIntentions moves you to the new controller."""
        with self._lock:
            if not (self._dev_key() and self._api_key):
                raise ValueError("SayIntentions isn't connected.")
            d = self._sapi("acceptLastHandoff")
        if not isinstance(d, dict):
            return {"accepted": False}
        return {"accepted": bool(d.get("accepted")), "station": d.get("station"), "frequency": d.get("frequency"),
                "message": d.get("message") or d.get("error")}

    def account_key(self) -> str:
        """For the datalink (acars.py), which logs on with it. Never passed to the page."""
        with self._lock:
            self._refresh_flight(self._clock())
            return self._api_key

    def pdc_defaults(self) -> dict:
        """What SayIntentions knows for a clearance request: callsign, airports, gate, the ATIS letter."""
        with self._lock:
            self._refresh_flight(self._clock())
            f = self._flight or {}
            origin = str(f.get("origin") or "").upper()
            word = re.search(r"\bINFORMATION\s+([A-Z]+)\b", str((self._wx.get(origin) or {}).get("atis") or "").upper())
            word = word.group(1) if word else ""
            letter = word if len(word) == 1 else word[0] if word in PHONETIC else ""
            callsign = next((str(c).upper() for c in (f.get("callsign_icao"), f.get("callsign"))
                             if c and CALLSIGN.match(str(c).upper())), "")
            return {"callsign": callsign, "origin": origin, "dest": str(f.get("destination") or "").upper(),
                    "stand": str(f.get("gate") or ""), "atis": letter}

    def _refresh_flight(self, now: float) -> None:
        if now - self._flight_at >= FLIGHT_EVERY_S:
            self._flight_at = now
            self._load_flight()

    def running(self) -> dict:
        """Only whether a SayIntentions flight is running: asks this PC, nothing online."""
        with self._lock:
            self._refresh_flight(self._clock())
            return {"running": self._flight is not None}

    def status(self) -> dict:
        """What the page shows, refreshed when it's old (so nothing is fetched while no one looks)."""
        with self._lock:
            now = self._clock()
            self._refresh_flight(now)
            keyed = bool(self._dev_key()) and bool(self._api_key)
            if self._flight and keyed:
                if now - self._comms_at >= COMMS_EVERY_S:
                    self._comms_at = now
                    self._load_comms()
                if now - self._squawk_at >= SQUAWK_EVERY_S:
                    self._squawk_at = now
                    self._load_squawk()
                key = ",".join(self._airports())
                if key != self._wx_key or now - self._wx_at >= WX_EVERY_S:
                    self._wx_key, self._wx_at = key, now
                    self._load_wx()
                if now - self._airspace_at >= AIRSPACE_EVERY_S:
                    self._airspace_at = now
                    self._load_airspace()
            return {
                "running": self._flight is not None,
                "flight": self._flight,
                "transcript": keyed,
                "comms": list(self._comms[-60:]) if keyed else [],
                "comms_error": self._comms_error if keyed else None,
                "squawk": self._squawk if keyed else None,
                "airports": self._wx if keyed else {},
                "airspace": self._airspace if keyed else None,
            }
