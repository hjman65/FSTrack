"""Discord presence: what it shows, and talking to (a stand-in for) the Discord app."""

import json
import socket
import struct
import sys
import threading

import pytest

from fstrack import discord
from fstrack.discord import DiscordPresence, activity
from fstrack.plan import Settings

PLAN = {"ofp_id": "1", "callsign": "DAL343", "origin": "RJTT", "destination": "PHNL", "aircraft_icao": "B772"}


def snap(phase="airborne", flight_id=7, plan=PLAN, plan_id="1", **t):
    return {
        "connected": True, "sim": "X-Plane 12", "plan": plan, "progress": {"to_go_nm": 1234.5} if plan else None,
        "telemetry": {"lat": 35.5, "lon": 139.8, "alt_ft": 34980.0, "vs_fpm": 0.0, "aircraft": "B77L", **t},
        "flight": {"phase": phase, "flight_id": flight_id, "plan_id": plan_id, "dep_ident": "RJTT", "block_off": 1000.7,
                   "takeoff": None, "callsign": None},
    }


def test_planned_flight():
    assert activity(snap()) == {"details": "DAL343 · RJTT → PHNL", "state": "Flying at 35,000 ft · 1,230 nm to go · B772",
                                "timestamps": {"start": 1000}}
    assert activity(snap(vs_fpm=1800, alt_ft=4400))["state"].startswith("Climbing through 4,500 ft")
    assert activity(snap(vs_fpm=-1800, alt_ft=12300))["state"].startswith("Descending through 12,000 ft")
    assert activity(snap("taxi_out"))["state"] == "Taxiing out · B772"
    assert activity(snap("landed"))["state"] == "Landed · B772"


def test_flight_without_its_plan():
    """A plan that isn't this flight's isn't shown as its route."""
    for s in (snap(plan=None), snap(plan_id=None)):
        assert activity(s)["details"] == "From RJTT"
        assert activity(s)["state"] == "Flying at 35,000 ft · B77L"


def test_before_a_flight():
    s = snap("idle", flight_id=None)
    assert activity(s, preflight=True) == {"details": "DAL343 · RJTT → PHNL", "state": "Preflight · B772"}
    assert activity(s) == {"details": "In X-Plane 12", "state": "On the ground · B77L"}


def test_nothing_without_a_sim():
    assert activity({**snap(), "connected": False, "telemetry": None}) is None


class FakeService:
    plans = None

    def __init__(self):
        self.snap = snap()

    def snapshot(self):
        return self.snap


class FakeDiscord:
    """The other end of the pipe: answers like the Discord app and keeps what it's sent."""

    def __init__(self, known_id="123"):
        self.known_id, self.activities, self.opened, self.conn = known_id, [], 0, None

    def open(self):
        ours, self.conn = socket.socketpair()
        ours.settimeout(5)
        self.opened += 1
        threading.Thread(target=self._serve, args=(self.conn,), daemon=True).start()
        f = ours.makefile("rwb", buffering=0)
        ours.close()
        return f

    def _serve(self, conn):
        f = conn.makefile("rwb")

        def send(op, data):
            body = json.dumps(data).encode()
            f.write(struct.pack("<II", op, len(body)) + body)
            f.flush()
        try:
            while head := f.read(8):
                op, size = struct.unpack("<II", head)
                data = json.loads(f.read(size))
                if op == discord.HANDSHAKE:
                    if data["client_id"] != self.known_id:
                        send(discord.CLOSE, {"code": 4000, "message": "Invalid Client ID"})
                        return
                    send(discord.FRAME, {"cmd": "DISPATCH", "evt": "READY"})
                elif op == discord.FRAME:
                    self.activities.append(data["args"]["activity"])
                    send(discord.PING, {"n": 1})  # must be answered, and not taken for the reply
                    send(discord.FRAME, {"cmd": "SET_ACTIVITY", "evt": None, "nonce": data["nonce"]})
        except OSError:
            pass


@pytest.fixture
def setup(tmp_path, monkeypatch):
    monkeypatch.setattr(discord, "APP_ID", "123")
    settings, app, service = Settings(tmp_path / "s.json"), FakeDiscord(), FakeService()
    p = DiscordPresence(service, settings, open_pipe=app.open)
    yield p, settings, app, service
    p._drop()


def test_off_until_switched_on(setup):
    p, settings, app, _ = setup
    p.tick()
    assert app.opened == 0 and p.state() == {"status": "off"}


def test_shows_and_updates(setup):
    p, settings, app, service = setup
    settings.update({"discord_presence": True})
    p.tick()
    p.tick()  # nothing new: not sent again
    assert len(app.activities) == 1 and p.state()["status"] == "connected"
    service.snap = {**snap(), "connected": False, "telemetry": None}
    p.tick()
    assert app.activities[-1] is None  # the sim closed: taken down
    settings.update({"discord_presence": False})
    p.tick()
    assert p.state()["status"] == "off" and p._pipe is None


def test_comes_back_after_discord_restarts(setup):
    p, settings, app, service = setup
    settings.update({"discord_presence": True})
    p.tick()
    app.conn.shutdown(socket.SHUT_RDWR)
    service.snap = snap("landed")
    p.tick()
    assert p.state()["status"] == "no_discord"
    p.tick()
    assert app.opened == 2 and app.activities[-1]["state"] == "Landed · B772"


def test_refused_is_tried_once(setup):
    p, settings, app, _ = setup
    app.known_id = "999"
    settings.update({"discord_presence": True})
    p.tick()
    p.tick()
    assert app.opened == 1 and p.state()["status"] == "refused"
    app.known_id = "123"
    for on in (False, True):
        settings.update({"discord_presence": on})
        p.tick()
    assert p.state()["status"] == "connected"


@pytest.mark.skipif(sys.platform != "win32", reason="Windows pipes")
def test_windows_pipe(setup, monkeypatch):
    """The real thing on Windows: a named pipe, opened the way Discord's is."""
    import _winapi

    name = r"\\.\pipe\discord-ipc-9"
    h = _winapi.CreateNamedPipe(name, _winapi.PIPE_ACCESS_DUPLEX, 0, 1, 65536, 65536, 0, 0)
    got = []

    def serve():
        try:
            _winapi.ConnectNamedPipe(h)  # reading before anyone has connected fails
        except OSError:
            pass  # connected already
        def read(n):
            out = b""
            while len(out) < n:
                out += _winapi.ReadFile(h, n - len(out))[0]
            return out
        for reply in ({"evt": "READY"}, {"evt": None}):
            _, size = struct.unpack("<II", read(8))
            got.append(json.loads(read(size)))
            body = json.dumps(reply).encode()
            _winapi.WriteFile(h, struct.pack("<II", discord.FRAME, len(body)) + body)

    th = threading.Thread(target=serve, daemon=True)
    th.start()
    done = []

    def client():  # in a thread: a pipe that never answers would hang the tests
        pipe = discord.DiscordPipe(discord._open_pipe(), "123")
        pipe.set_activity({"state": "Landed"})
        pipe.close()
        done.append(True)

    c = threading.Thread(target=client, daemon=True)
    c.start()
    c.join(10)
    assert done, got
    assert got[0]["client_id"] == "123" and got[1]["args"]["activity"] == {"state": "Landed"}
    _winapi.CloseHandle(h)
