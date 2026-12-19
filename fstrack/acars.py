"""Datalink with SayIntentions ATC: ask for your departure clearance (PDC) by CPDLC, answer it, and send
ATC a free-text telex (a request, a question).

SayIntentions runs its own ACARS network, a drop-in replacement for Hoppie's: every call is a POST
to connect.html with your logon (your SayIntentions account key, read from its flight file), `from`
(your callsign), `to`, `type` and `packet`. It answers `ok ...` or `error {why}`. FSTrack only:

- sends the request: a telex to the departure airport, in the usual PDC wording
  ("REQUEST PREDEP CLEARANCE ASA42 B738 TO KPDX AT KSEA STAND N12 ATIS C"),
- polls for the answer (`ok {KSEA cpdlc {/data2/3//WU/CLD ...}} {...}`), and
- sends a telex you write to the station you name (an airport or centre, like KSEA or KZSE),
- answers a CPDLC message that asks for one (WILCO, UNABLE, ROGER...): `/data2/<ours>/<theirs>/N/WILCO`.

The network asks for a poll every 45-75 s, or every 20 s for a short while when something's going on.
So FSTrack polls only after it sends something: every 20 s for 5 minutes after anything happens, then about once
a minute, and stops 20 minutes after the last thing (or once the clearance is answered).

The callsign must be the one SayIntentions knows the flight by, or the answer goes to someone else.
"""

from __future__ import annotations

import logging
import random
import re
import threading
import time
import urllib.parse
import urllib.request

log = logging.getLogger(__name__)

URL = "https://acars.sayintentions.ai/acars/system/connect.html"
BUSY_POLL_S = 20.0
BUSY_FOR_S = 300
IDLE_POLL_S = (45.0, 75.0)
WATCH_FOR_S = 1200.0
MAX_MESSAGES = 30
# What each kind of CPDLC message may be answered with (its "response attribute").
ANSWERS = {"WU": ("WILCO", "UNABLE", "STANDBY"), "AN": ("AFFIRM", "NEGATIVE", "STANDBY"), "R": ("ROGER", "STANDBY")}
_ITEM = re.compile(r"\{([A-Z0-9]+)\s+([a-z\-]+)\s+\{([^}]*)\}\}")
_CPDLC = re.compile(r"^/data2/(\d+)/(\d*)/([A-Z]{1,2})/(.*)$", re.DOTALL)
_ICAO = re.compile(r"^[A-Z]{4}$")
_STATION = re.compile(r"^[A-Z0-9]{3,8}$")
TELEX_MAX = 200
_TYPE = re.compile(r"^[A-Z0-9]{2,4}$")
CALLSIGN = re.compile(r"^[A-Z0-9]{2,8}$")  # also what sayintentions.py offers as the callsign


def _post(url: str, fields: dict, timeout: float = 15.0) -> str:
    data = urllib.parse.urlencode(fields).encode()
    req = urllib.request.Request(url, data=data, headers={"User-Agent": "FSTrack"})
    with urllib.request.urlopen(req, timeout=timeout) as r:  # noqa: S310 - fixed URL above
        return r.read().decode("utf-8", "replace")


def pdc_request(callsign: str, actype: str, origin: str, dest: str, stand: str = "", atis: str = "") -> str:
    text = f"REQUEST PREDEP CLEARANCE {callsign} {actype} TO {dest} AT {origin}"
    if stand:
        text += f" STAND {stand}"
    if atis:
        text += f" ATIS {atis}"
    return text


def readable(text: str) -> str:
    """CPDLC marks the parts filled in with @ (@KPDX@): drop the marks, keep the lines."""
    return "\n".join(" ".join(line.replace("@", " ").split()) for line in text.replace("\r", "").split("\n")).strip()


class Datalink:
    def __init__(self, logon=lambda: "", post=_post, clock=time.time, rand=random.uniform):
        self._logon = logon  # returns the SayIntentions account key ("" without a SayIntentions flight)
        self._post = post
        self._clock = clock
        self._rand = rand
        self._lock = threading.Lock()  # the state below; never held while waiting on the network
        self._net = threading.Lock()  # one call to the network at a time
        self._callsign: str | None = None
        self._station: str | None = None
        self._request: str | None = None
        self._sent_at: float | None = None
        self._waiting = False
        self._messages: list[dict] = []
        self._next_id = 1
        self._min = 1  # our CPDLC message numbers
        self._busy_until = 0.0
        self._watch_until = 0.0
        self._next_poll = float("inf")
        self._error: str | None = None
        self._thread: threading.Thread | None = None
        self._stop = threading.Event()

    # ------------------------------------------------------------------ network
    def _call(self, callsign: str, to: str, kind: str, packet: str = "") -> str:
        """One call to the network, with self._net held and self._lock not: state() answers meanwhile.
        Any failure is a ValueError saying what went wrong, and is shown until a call works."""
        try:
            logon = self._logon()
            if not logon:
                raise ValueError("Start a SayIntentions flight first: FSTrack logs on to its datalink with your account key.")
            try:
                reply = self._post(URL, {"logon": logon, "from": callsign, "to": to, "type": kind, "packet": packet}).strip()
            except Exception as exc:  # noqa: BLE001 - offline, or the network is down
                raise ValueError("SayIntentions' datalink didn't answer.") from exc
            if reply.startswith("error"):
                why = re.search(r"\{(.*)\}", reply, re.DOTALL)
                raise ValueError(f"SayIntentions datalink: {(why.group(1) if why else reply[5:]).strip() or 'error'}")
            if not reply.startswith("ok"):
                raise ValueError("SayIntentions datalink answered something unexpected.")
        except ValueError as exc:
            with self._lock:
                self._error = str(exc)
            raise
        with self._lock:
            self._error = None
        return reply[2:]

    def _active(self, now: float) -> None:
        """Something happened: poll often for a while, and keep watching."""
        self._busy_until = now + BUSY_FOR_S
        self._watch_until = now + WATCH_FOR_S
        self._next_poll = min(self._next_poll, now + BUSY_POLL_S)

    # ------------------------------------------------------------------ actions
    def request_pdc(self, callsign: str, actype: str, origin: str, dest: str, stand: str = "", atis: str = "") -> dict:
        callsign, actype, origin, dest = (str(v or "").strip().upper() for v in (callsign, actype, origin, dest))
        stand = "".join(str(stand or "").upper().split())[:8]
        atis = str(atis or "").strip().upper()[:1]
        if not CALLSIGN.match(callsign):
            raise ValueError("Enter your callsign as SayIntentions knows it, like ASA42.")
        if not _ICAO.match(origin) or not _ICAO.match(dest):
            raise ValueError("Enter the departure and arrival airports as ICAO codes, like KSEA.")
        if not _TYPE.match(actype):
            raise ValueError("Enter the aircraft's ICAO type, like B738.")
        if atis and not atis.isalpha():
            raise ValueError("The ATIS is one letter.")
        text = pdc_request(callsign, actype, origin, dest, stand, atis)
        with self._net:
            self._call(callsign, origin, "telex", text)
            with self._lock:
                now = self._sent_by(callsign)
                self._station, self._request, self._sent_at, self._waiting = origin, text, now, True
                self._next_poll = float("inf")
                self._active(now)
        self._start()
        return self.state()

    def send_telex(self, callsign: str, to: str, text: str) -> dict:
        """A message you wrote, to the station you name. Its answer turns up with the others."""
        callsign, to = (str(v or "").strip().upper() for v in (callsign, to))
        text = " ".join(str(text or "").upper().split())[:TELEX_MAX]
        if not CALLSIGN.match(callsign):
            raise ValueError("Enter your callsign as SayIntentions knows it, like ASA42.")
        if not _STATION.match(to):
            raise ValueError("Enter who it's for: an airport or centre, like KSEA.")
        if not text:
            raise ValueError("The message is empty.")
        with self._net:
            self._call(callsign, to, "telex", text)
            with self._lock:
                self._active(self._sent_by(callsign))
        self._start()
        return {**self.state(), "sent": text, "to": to}

    def _sent_by(self, callsign: str) -> float:
        """With self._lock held, after a send works: a new callsign is a new flight. Returns the time."""
        if callsign != self._callsign:
            self._messages, self._min = [], 1
            self._station = self._request = self._sent_at = None
            self._waiting = False
        self._callsign = callsign
        return self._clock()

    def reply(self, msg_id: int, answer: str) -> dict:
        answer = str(answer or "").upper()
        with self._net:
            with self._lock:
                m = next((m for m in self._messages if m["id"] == msg_id), None)
                if m is None:
                    raise KeyError(msg_id)
                if answer not in ANSWERS.get(m["rr"] or "", ()):
                    raise ValueError("That message can't be answered that way.")
                if m["answered"] and m["answered"] != "STANDBY":
                    raise ValueError(f"Already answered {m['answered']}.")
                callsign, packet = self._callsign, f"/data2/{self._min}/{m['min']}/N/{answer}"
            self._call(callsign, m["from"], "cpdlc", packet)
            with self._lock:
                self._min += 1
                m["answered"] = answer
                self._active(self._clock())
        return self.state()

    # ------------------------------------------------------------------ polling
    def tick(self) -> None:
        """Poll if it's time. Called every couple of seconds by the thread (and by tests)."""
        with self._lock:
            now = self._clock()
            if not self._callsign or now < self._next_poll:
                return
            if now > self._watch_until:
                self._next_poll = float("inf")
                return
            callsign = self._callsign
        with self._net:
            try:
                got = self._call(callsign, "SERVER", "poll")
            except ValueError:
                got = ""  # shown as the error; tried again next time
        with self._lock:
            if self._take(got, now):
                self._active(now)
            self._next_poll = now + (BUSY_POLL_S if now < self._busy_until else self._rand(*IDLE_POLL_S))

    def _take(self, got: str, now: float) -> bool:
        """Keep the messages a poll brought that are for people. True if there were any."""
        took = False
        for frm, kind, packet in _ITEM.findall(got):
            m = {"id": self._next_id, "t": now, "from": frm, "kind": kind, "rr": None, "min": None, "answered": None}
            if kind == "cpdlc":
                c = _CPDLC.match(packet.strip())
                if not c:
                    continue
                m |= {"min": int(c.group(1)), "rr": c.group(3) if c.group(3) in ANSWERS else None, "text": readable(c.group(4))}
            elif kind == "telex":
                m["text"] = readable(packet)
            else:
                continue  # position reports and the like
            self._next_id += 1
            self._messages.append(m)
            took = True
            if frm == self._station:
                self._waiting = False
        del self._messages[:-MAX_MESSAGES]
        return took

    def _start(self) -> None:
        if self._thread and self._thread.is_alive():
            return
        self._stop.clear()
        self._thread = threading.Thread(target=self._run, name="datalink", daemon=True)
        self._thread.start()

    def _run(self) -> None:
        while not self._stop.wait(2.0):
            self.tick()
            with self._lock:
                if self._next_poll == float("inf"):
                    return  # watched long enough: the next request starts it again

    def stop(self) -> None:
        self._stop.set()

    # ------------------------------------------------------------------ state
    def state(self) -> dict:
        with self._lock:
            now = self._clock()
            return {
                "callsign": self._callsign,
                "station": self._station,
                "request": self._request,
                "sent_ago_s": round(now - self._sent_at) if self._sent_at is not None else None,
                "waiting": self._waiting,
                "listening": self._next_poll != float("inf"),
                "error": self._error,
                "messages": [{"id": m["id"], "from": m["from"], "kind": m["kind"], "text": m["text"], "answered": m["answered"],
                              "answers": list(ANSWERS.get(m["rr"] or "", ())), "ago_s": round(now - m["t"])}
                             for m in self._messages],
            }
