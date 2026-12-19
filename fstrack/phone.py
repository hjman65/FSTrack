"""The FSTrack Android app: pairing, and the network listener it connects to.

FSTrack's main server only listens on this PC (127.0.0.1). When "Phone app" is switched on in
Settings, a second listener opens on the local network, on the next port up (8788 by default).
That one serves the same map, but only to phones that have paired:

1. FSTrack shows a 6-digit code in Settings. It's valid for 10 minutes, for one phone, and
   five wrong guesses throw it away.
2. The app sends the code to /api/phone/pair and gets a long random token back. FSTrack keeps
   only a hash of it, per phone, so each phone can be removed on its own.
3. The app sends that token with every request (a cookie, so the map's own requests and its
   live websocket carry it too).

Phones find the PC with a UDP broadcast on the same port: FSTrack answers with its name and
the port, nothing else. Pairing still needs the code shown on this PC.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import logging
import secrets
import socket
import threading
import time
import uuid
from http.cookies import SimpleCookie
from pathlib import Path

from . import __version__
from .route import MIN_GS_FOR_ETA

log = logging.getLogger(__name__)

CODE_TTL_S = 600
MAX_ATTEMPTS = 5
MAX_DEVICES = 20
TOKEN_COOKIE = "fstrack_token"
TOKEN_HEADER = b"x-fstrack-token"
DISCOVERY_REQUEST = b"FSTRACK-DISCOVER-1"
# Reachable on the phone listener without a token: everything else needs one.
OPEN_PATHS = ("/api/phone/pair", "/api/phone/hello")


class PairError(Exception):
    pass


def _hash(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


class PhoneAccess:
    """Whether phones may connect, the current pairing code, and the paired phones."""

    def __init__(self, path: Path | None, clock=time.time, name: str | None = None):
        self.path = path
        self._clock = clock
        self.name = (name or socket.gethostname() or "this PC")[:64]
        self._lock = threading.Lock()
        self._code: str | None = None
        self._code_expires = 0.0
        self._attempts = 0
        data = {}
        if path is not None:
            try:
                data = json.loads(path.read_text(encoding="utf-8"))
            except FileNotFoundError:
                pass
            except (OSError, ValueError) as exc:
                log.warning("Couldn't read phone settings, starting fresh: %s", exc)
        self.enabled = bool(data.get("enabled", False))
        self.server_id = str(data.get("server_id") or uuid.uuid4())
        self.devices: list[dict] = [d for d in data.get("devices", []) if isinstance(d, dict) and d.get("token_sha256")]

    def _save(self) -> None:
        if self.path is None:
            return
        self.path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.path.with_suffix(".tmp")
        tmp.write_text(json.dumps({"enabled": self.enabled, "server_id": self.server_id, "devices": self.devices},
                                  indent=2), encoding="utf-8")
        tmp.replace(self.path)

    def set_enabled(self, enabled: bool) -> None:
        with self._lock:
            self.enabled = bool(enabled)
            if not enabled:
                self._code = None
            self._save()

    # ---- pairing code
    def code(self) -> tuple[str, int]:
        """The current code and its seconds left, making a new one if needed."""
        with self._lock:
            now = self._clock()
            if self._code is None or now >= self._code_expires:
                self._new_code(now)
            return self._code, int(self._code_expires - now)

    def new_code(self) -> tuple[str, int]:
        with self._lock:
            self._new_code(self._clock())
        return self.code()

    def _new_code(self, now: float) -> None:
        self._code = f"{secrets.randbelow(10**6):06d}"
        self._code_expires = now + CODE_TTL_S
        self._attempts = 0

    def pair(self, code: str, device: str) -> dict:
        with self._lock:
            if not self.enabled:
                raise PairError("Phone connections are switched off in FSTrack's settings")
            if self._code is None or self._clock() >= self._code_expires:
                raise PairError("That code has expired: use the new one in FSTrack's settings")
            if not hmac.compare_digest(str(code).strip(), self._code):
                self._attempts += 1
                if self._attempts >= MAX_ATTEMPTS:
                    self._code = None  # stop guessing: a new code is shown in Settings
                raise PairError("Wrong code")
            self._code = None  # one phone per code
            token = secrets.token_urlsafe(32)
            dev = {"id": uuid.uuid4().hex[:12], "name": (str(device).strip() or "Phone")[:64],
                   "token_sha256": _hash(token), "paired_at": int(self._clock())}
            self.devices = (self.devices + [dev])[-MAX_DEVICES:]
            self._save()
        log.info("Paired a phone: %s", dev["name"])
        return {"token": token, "server_id": self.server_id, "name": self.name, "device_id": dev["id"]}

    def check(self, token: str | None) -> dict | None:
        """The paired phone this token belongs to, if any."""
        if not token:
            return None
        h = _hash(token)
        found = None
        for d in self.devices:  # compare against all of them, so timing says nothing
            if hmac.compare_digest(d["token_sha256"], h):
                found = d
        return found

    def remove(self, device_id: str) -> bool:
        with self._lock:
            before = len(self.devices)
            self.devices = [d for d in self.devices if d["id"] != device_id]
            self._save()
            return len(self.devices) < before

    def public_devices(self) -> list[dict]:
        return [{"id": d["id"], "name": d["name"], "paired_at": d.get("paired_at")} for d in self.devices]


def lan_addresses() -> list[str]:
    """This PC's IPv4 addresses on the local network, the one with the default route first."""
    found: list[str] = []
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.connect(("192.0.2.1", 9))  # TEST-NET address: picks a route, sends nothing
            found.append(s.getsockname()[0])
    except OSError:
        pass
    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            ip = info[4][0]
            if ip not in found:
                found.append(ip)
    except OSError:
        pass
    return [ip for ip in found if not ip.startswith(("127.", "169.254.", "0."))]


def _token_from(scope) -> str | None:
    for k, v in scope.get("headers", []):
        if k == TOKEN_HEADER:
            return v.decode("latin-1")
    for k, v in scope.get("headers", []):
        if k == b"cookie":
            try:
                c = SimpleCookie(v.decode("latin-1"))
            except Exception:  # noqa: BLE001 - a malformed cookie is just no token
                continue
            if TOKEN_COOKIE in c:
                return c[TOKEN_COOKIE].value
    return None


class PhoneGate:
    """ASGI wrapper for the network listener: paired phones only."""

    def __init__(self, app, access: PhoneAccess):
        self.app = app
        self.access = access

    async def __call__(self, scope, receive, send):
        if scope["type"] not in ("http", "websocket"):
            return await self.app(scope, receive, send)
        path = scope.get("path", "")
        if not self.access.enabled:
            return await self._deny(scope, receive, send, 503, "Phone connections are switched off")
        if path in OPEN_PATHS:
            return await self.app(scope, receive, send)
        if path.startswith("/api/phone"):  # pairing admin is for this PC only
            return await self._deny(scope, receive, send, 403, "Not available from a phone")
        if self.access.check(_token_from(scope)) is None:
            return await self._deny(scope, receive, send, 401, "Pair this phone in the FSTrack app first")
        return await self.app(scope, receive, send)

    @staticmethod
    async def _deny(scope, receive, send, status: int, message: str):
        if scope["type"] == "websocket":
            await receive()  # websocket.connect
            await send({"type": "websocket.close", "code": 4000 + status})
            return
        body = json.dumps({"detail": message}).encode()
        await send({"type": "http.response.start", "status": status,
                    "headers": [(b"content-type", b"application/json"), (b"content-length", str(len(body)).encode()),
                                (b"cache-control", b"no-store")]})
        await send({"type": "http.response.body", "body": body})


class PhoneServer:
    """Starts and stops the network listener (and the discovery responder) on demand."""

    def __init__(self, access: PhoneAccess, port: int, host: str = "0.0.0.0"):
        self.access = access
        self.port = port
        self.host = host
        self.app = None
        self.error: str | None = None
        self._server = None
        self._thread: threading.Thread | None = None
        self._udp: socket.socket | None = None
        self._lock = threading.Lock()

    def attach(self, app) -> None:
        self.app = app

    @property
    def listening(self) -> bool:
        return self._server is not None and self._server.started

    def set_enabled(self, enabled: bool) -> None:
        self.access.set_enabled(enabled)
        if enabled:
            self.start()
        else:
            self.stop()

    def start(self) -> None:
        import uvicorn  # here, so importing this module stays cheap for tests

        with self._lock:
            if self.app is None or self.listening:
                return
            self.error = None
            try:
                with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
                    s.bind((self.host, self.port))
            except OSError:
                self.error = f"Port {self.port} is in use by another program"
                log.warning("Phone listener: %s", self.error)
                return
            config = uvicorn.Config(PhoneGate(self.app, self.access), host=self.host, port=self.port,
                                    lifespan="off", log_level="warning", log_config=None, ws_ping_interval=20)
            self._server = uvicorn.Server(config)
            self._thread = threading.Thread(target=self._server.run, name="phone-server", daemon=True)
            self._thread.start()
            deadline = time.time() + 5
            while not self._server.started and self._thread.is_alive() and time.time() < deadline:
                time.sleep(0.05)
            if not self._server.started:
                self.error = "Couldn't open the network listener"
                self._server.should_exit = True
                self._server = None
                return
            self._start_discovery()
            log.info("Phone listener on port %d (%s)", self.port, ", ".join(lan_addresses()) or "no network")

    def stop(self) -> None:
        with self._lock:
            if self._udp is not None:
                try:
                    self._udp.close()
                except OSError:
                    pass
                self._udp = None
            if self._server is not None:
                self._server.should_exit = True
                if self._thread is not None:
                    self._thread.join(timeout=5)
                self._server = None
                log.info("Phone listener stopped")

    # ---- discovery
    def _start_discovery(self) -> None:
        try:
            udp = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
            if hasattr(socket, "SIO_UDP_CONNRESET"):
                # Windows: a reply to a phone that has already gone makes the next read fail with
                # "connection reset". Switch that off; the loop below copes with it as well.
                udp.ioctl(socket.SIO_UDP_CONNRESET, False)
            udp.bind((self.host, self.port))
            udp.settimeout(1.0)
        except OSError as exc:
            log.warning("Phone discovery unavailable (the app can still connect by address): %s", exc)
            return
        self._udp = udp
        threading.Thread(target=self._answer, args=(udp,), name="phone-discovery", daemon=True).start()

    def discovery_reply(self) -> bytes:
        return json.dumps({"app": "fstrack", "id": self.access.server_id, "name": self.access.name,
                           "port": self.port, "version": __version__}).encode()

    def _answer(self, udp: socket.socket) -> None:
        while self._udp is udp:
            try:
                data, addr = udp.recvfrom(512)
            except (socket.timeout, ConnectionResetError):
                continue
            except OSError:
                return
            if data.strip() == DISCOVERY_REQUEST and self.access.enabled:
                try:
                    udp.sendto(self.discovery_reply(), addr)
                except OSError:
                    pass

    def state(self) -> dict:
        return {"enabled": self.access.enabled, "listening": self.listening, "error": self.error,
                "port": self.port, "addresses": lan_addresses(), "name": self.access.name,
                "devices": self.access.public_devices()}


# ------------------------------------------------------------ notifications
ALERT_EVENTS = ("takeoff", "touchdown")
# Events are numbered from 1 each time FSTrack starts: this tells the app when that happened.
BOOT_ID = uuid.uuid4().hex[:12]


def flight_brief(snap: dict, now: float, datalink: dict | None = None) -> dict:
    """What the Android app's notifications need, from the live snapshot: small enough to ask for
    every few seconds while the phone is in a pocket.

    Times are durations from now (left_s, tod_in_s), not clock times, so a phone whose clock
    differs from this PC's still counts down right. Time left matches the Live card (renderSched in
    plan.js): with the plan's schedule, its pace for the rest of the route plus the planned taxi in;
    otherwise the ground-speed ETA.
    """
    f = snap.get("flight") or {}
    t = snap.get("telemetry") or {}
    phase = f.get("phase", "idle")
    p = snap.get("plan") or {}
    planned = bool(p) and (not f.get("flight_id") or f.get("plan_id") == p.get("ofp_id"))
    if not planned:
        p = {}
    pr = snap.get("progress") if planned else None

    frac = None
    if phase == "landed":
        frac = 1.0
    elif pr and pr.get("total_nm"):
        frac = max(0.0, min(1.0, 1 - pr["to_go_nm"] / pr["total_nm"]))
    elif planned or phase == "taxi_out":
        frac = 0.0

    left = None
    if phase == "airborne":
        air, block, taxi_in = p.get("est_air_s"), p.get("est_block_s"), p.get("taxi_in_s")
        if taxi_in is None:
            taxi_in = max(0, block - air) / 2 if block is not None and air is not None else 0
        if (p.get("sched_out") or p.get("sched_in")) and f.get("takeoff") and air is not None:
            arrives = now + air * (pr["to_go_nm"] / pr["total_nm"]) + taxi_in if pr and pr.get("total_nm") \
                else f["takeoff"] + air + taxi_in
        else:
            arrives = (pr or {}).get("dest_eta")
        if arrives is not None:
            left = max(0, round(arrives - now))

    tod_in = None
    gs = t.get("ground_speed_kt") or 0
    if phase == "airborne" and pr and pr.get("tod_nm") is not None and gs >= MIN_GS_FOR_ETA:
        tod_in = round(pr["tod_nm"] / gs * 3600)

    return {
        "connected": bool(snap.get("connected")),
        "sim": snap.get("sim"),
        "phase": phase,
        "flight_id": f.get("flight_id"),
        "callsign": p.get("callsign") or f.get("callsign"),
        "origin": p.get("origin") if planned else f.get("dep_ident"),
        "destination": p.get("destination"),
        "landing_vs_fpm": f.get("landing_vs_fpm"),
        "progress": None if frac is None else round(frac, 4),
        "left_s": left,
        "tod_in_s": tod_in,
        "tod_nm": pr.get("tod_nm") if pr else None,
        "boot": BOOT_ID,
        # Datalink messages from ATC (a clearance): the app shows them, and can answer WILCO.
        "datalink": [{k: m[k] for k in ("id", "from", "text", "answers", "answered", "ago_s")}
                     for m in (datalink or {}).get("messages", [])[-5:]],
        # Waiting for one: the app keeps asking, also at the gate with the app closed.
        "datalink_listening": bool((datalink or {}).get("listening")),
        # Only what the app alerts on, and how long ago (the phone's clock may not match this PC's).
        "events": [{"seq": e["seq"], "event": e["event"], "ago_s": max(0, round(now - e["t"]))}
                   for e in snap.get("events", []) if e["event"].split(":")[0] in ALERT_EVENTS],
    }
