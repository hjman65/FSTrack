"""Discord Rich Presence: your flight on your Discord profile, while it's switched on in Settings.

Talks to the Discord app on this PC over its local pipe (no login, no network, no extra package).
Each message is two little-endian uint32s (opcode, length) and JSON. Discord takes the presence
down by itself when the pipe closes.
"""

from __future__ import annotations

import json
import logging
import os
import socket
import struct
import sys
import threading
import time
import uuid

log = logging.getLogger(__name__)

# The Discord application whose name and icon show on the profile ("Playing FSTrack"), from
# discord.com/developers/applications. Not a secret.
APP_ID = "1582643058737029142"

TICK_S = 5.0  # Discord allows 5 updates every 20 s
RESEND_S = 60.0  # an unchanged presence is sent again this often, which notices Discord closing
IO_TIMEOUT_S = 5.0
MAX_FRAME = 1_000_000
HANDSHAKE, FRAME, CLOSE, PING, PONG = range(5)
CLIMB_FPM = 300


class BadAppId(Exception):
    """Discord doesn't know the application ID."""


def _open_pipe():
    """Discord's local pipe, or None when Discord isn't running."""
    for i in range(10):
        if sys.platform == "win32":
            try:
                return open(rf"\\.\pipe\discord-ipc-{i}", "r+b", buffering=0)  # noqa: SIM115
            except OSError:
                continue
        base = os.environ.get("XDG_RUNTIME_DIR") or os.environ.get("TMPDIR") or "/tmp"
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        s.settimeout(IO_TIMEOUT_S)
        try:
            s.connect(os.path.join(base, f"discord-ipc-{i}"))
        except OSError:
            s.close()
            continue
        f = s.makefile("rwb", buffering=0)
        s.close()  # the file keeps the connection open
        return f
    return None


class DiscordPipe:
    """One connection to the Discord app. Raises OSError when it's lost."""

    def __init__(self, pipe, app_id: str):
        self.pipe = pipe
        self._send(HANDSHAKE, {"v": 1, "client_id": app_id})
        self._reply()

    def _send(self, op: int, data: dict) -> None:
        body = json.dumps(data).encode()
        left = memoryview(struct.pack("<II", op, len(body)) + body)
        while left:
            left = left[self.pipe.write(left) or 0:]

    def _read(self, n: int) -> bytes:
        out = b""
        while len(out) < n:
            got = self.pipe.read(n - len(out))
            if not got:
                raise ConnectionError("Discord closed the connection")
            out += got
        return out

    def _reply(self) -> dict:
        while True:
            op, size = struct.unpack("<II", self._read(8))
            if size > MAX_FRAME:
                raise ConnectionError("not a Discord message")
            try:
                data = json.loads(self._read(size) or b"{}")
            except ValueError as exc:
                raise ConnectionError("not a Discord message") from exc
            if op == PING:
                self._send(PONG, data)
            elif op == CLOSE:
                if data.get("code") == 4000:
                    raise BadAppId(data.get("message") or "Invalid Client ID")
                raise ConnectionError(data.get("message") or "Discord closed the connection")
            elif op == FRAME:
                return data

    def set_activity(self, activity: dict | None) -> None:
        self._send(FRAME, {"cmd": "SET_ACTIVITY", "nonce": str(uuid.uuid4()),
                           "args": {"pid": os.getpid(), "activity": activity}})
        r = self._reply()
        if r.get("evt") == "ERROR":
            log.warning("Discord didn't take the presence: %s", (r.get("data") or {}).get("message"))

    def close(self) -> None:
        try:
            self.pipe.close()
        except OSError:
            pass


def _altitude(ft: float) -> str:
    step = 1000 if ft >= 10000 else 500
    return f"{max(0, round(ft / step) * step):,} ft"


def activity(snap: dict, preflight: bool = False) -> dict | None:
    """What to show for a service snapshot: None with no sim running.

    preflight: no flight is going yet, but the aircraft is at the loaded plan's departure airport.
    """
    t, f, plan = snap.get("telemetry"), snap["flight"], snap.get("plan")
    if not snap.get("connected") or not t:
        return None
    flying = f.get("flight_id") is not None
    planned = plan if plan and (f.get("plan_id") == plan["ofp_id"] if flying else preflight) else None
    prog = snap.get("progress") if planned else None

    if planned:
        route = f"{planned['origin']} → {planned['destination']}"
    else:
        route = f"From {f['dep_ident']}" if flying and f.get("dep_ident") else ""
    callsign = (planned or {}).get("callsign") or (f.get("callsign") if flying else "") or ""
    aircraft = (planned or {}).get("aircraft_icao") or t.get("aircraft") or ""

    phase = f.get("phase")
    if phase == "airborne":
        vs, alt = t.get("vs_fpm") or 0, _altitude(t["alt_ft"])
        doing = (f"Climbing through {alt}" if vs > CLIMB_FPM else f"Descending through {alt}" if vs < -CLIMB_FPM
                 else f"Flying at {alt}")
        if prog and prog.get("to_go_nm") is not None:
            doing += f" · {round(prog['to_go_nm'] / 10) * 10:,} nm to go"
    else:
        doing = {"taxi_out": "Taxiing out", "landed": "Landed"}.get(phase) or ("Preflight" if planned else "On the ground")

    details = " · ".join(x for x in (callsign, route) if x) or f"In {snap.get('sim') or 'the simulator'}"
    out = {"details": details[:128], "state": " · ".join(x for x in (doing, aircraft[:40]) if x)[:128]}
    start = f.get("block_off") or f.get("takeoff") if flying else None
    if start:
        out["timestamps"] = {"start": int(start)}  # Discord counts up from here
    return out


class DiscordPresence:
    """Background thread that keeps the presence up to date while the setting is on."""

    def __init__(self, service, settings, open_pipe=_open_pipe):
        self.service = service
        self.settings = settings
        self._open = open_pipe
        self._pipe: DiscordPipe | None = None
        self._refused = False  # Discord doesn't know APP_ID
        self._sent: dict | None = None
        self._sent_at = 0.0
        self._wake = threading.Event()
        self._stopping = False
        self._thread: threading.Thread | None = None

    def start(self) -> None:
        self._thread = threading.Thread(target=self._run, name="discord", daemon=True)
        self._thread.start()

    def stop(self) -> None:
        self._stopping = True
        self._wake.set()
        if self._thread:
            self._thread.join(timeout=2)

    def wake(self) -> None:
        """The settings changed: act on them now."""
        self._wake.set()

    def state(self) -> dict:
        if not self.settings.get().get("discord_presence"):
            return {"status": "off"}
        if self._refused:
            return {"status": "refused"}
        return {"status": "connected" if self._pipe is not None else "no_discord"}

    def _drop(self) -> None:
        if self._pipe is not None:
            self._pipe.close()
        self._pipe = None
        self._sent = None

    def _current(self) -> dict | None:
        snap = self.service.snapshot()
        t, plans = snap["telemetry"], self.service.plans
        return activity(snap, bool(t and plans and plans.match_origin(t["lat"], t["lon"])))

    def tick(self) -> None:
        if not self.settings.get().get("discord_presence"):
            self._refused = False  # switching it off and on tries again
            self._drop()
            return
        if self._refused:
            return
        try:
            if self._pipe is None:
                raw = self._open()
                if raw is None:
                    return
                try:
                    self._pipe = DiscordPipe(raw, APP_ID)
                except BaseException:
                    raw.close()
                    raise
                self._sent_at = 0.0
                log.info("Connected to Discord")
            now = self._current()
            if now != self._sent or time.monotonic() - self._sent_at >= RESEND_S:
                self._pipe.set_activity(now)
                self._sent, self._sent_at = now, time.monotonic()
        except BadAppId as exc:
            log.warning("Discord refused the application ID: %s", exc)
            self._refused = True
            self._drop()
        except OSError as exc:
            log.info("Lost Discord: %s", exc)
            self._drop()

    def _run(self) -> None:
        while not self._stopping:
            self._wake.clear()
            try:
                self.tick()
            except Exception:  # noqa: BLE001 - never worth more than a missing presence
                log.exception("Discord presence failed")
                self._drop()
            if not self._stopping:
                self._wake.wait(TICK_S)
        self._drop()
