import json
import random
import socket
import urllib.error
import urllib.request

import pytest
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from fstrack.logbook import Logbook
from fstrack.phone import DISCOVERY_REQUEST, MAX_ATTEMPTS, PairError, PhoneAccess, PhoneGate, PhoneServer
from fstrack.server import create_app
from fstrack.service import TrackerService
from fstrack.tracker import FlightTracker


class Clock:
    def __init__(self):
        self.t = 1000.0

    def __call__(self):
        return self.t


def test_pairing_codes(tmp_path):
    clock = Clock()
    acc = PhoneAccess(tmp_path / "phone.json", clock=clock, name="SIMPC")
    code, left = acc.code()
    with pytest.raises(PairError, match="switched off"):
        acc.pair(code, "Pixel")
    acc.set_enabled(True)
    code, left = acc.code()
    assert len(code) == 6 and code.isdigit() and left == 600
    assert acc.code()[0] == code  # stays the same until it expires

    clock.t += 601
    with pytest.raises(PairError, match="expired"):
        acc.pair(code, "Pixel")
    code, _ = acc.code()
    wrong = "000000" if code != "000000" else "111111"
    for _ in range(MAX_ATTEMPTS):
        with pytest.raises(PairError, match="Wrong"):
            acc.pair(wrong, "Pixel")
    with pytest.raises(PairError, match="expired"):  # too many guesses: that code is gone
        acc.pair(code, "Pixel")

    code, _ = acc.code()
    res = acc.pair(code, "  Pixel 8  ")
    assert res["name"] == "SIMPC" and res["server_id"] == acc.server_id and len(res["token"]) > 30
    assert acc.check(res["token"])["name"] == "Pixel 8"
    assert acc.check("nope") is None and acc.check(None) is None
    with pytest.raises(PairError):  # one phone per code
        acc.pair(code, "Other")

    # Saved without the token itself; survives a restart.
    saved = (tmp_path / "phone.json").read_text()
    assert res["token"] not in saved
    again = PhoneAccess(tmp_path / "phone.json", clock=clock)
    assert again.enabled and again.server_id == acc.server_id and again.check(res["token"])
    assert again.remove(res["device_id"]) and again.check(res["token"]) is None
    assert not again.remove(res["device_id"])


def paired(tmp_path):
    logbook = Logbook(":memory:")
    acc = PhoneAccess(tmp_path / "phone.json", name="SIMPC")
    acc.set_enabled(True)
    phone = PhoneServer(acc, port=0)
    app = create_app(TrackerService([], FlightTracker(logbook)), logbook, phone=phone)
    return app, acc, phone


def test_gate_lets_only_paired_phones_in(tmp_path):
    app, acc, _ = paired(tmp_path)
    with TestClient(PhoneGate(app, acc)) as c:
        assert c.get("/").status_code == 401
        assert c.get("/api/status").status_code == 401
        hello = c.get("/api/phone/hello").json()
        assert hello["name"] == "SIMPC" and hello["paired"] is False
        assert c.post("/api/phone/pair", json={"code": "nope", "device": "x"}).status_code == 403
        token = c.post("/api/phone/pair", json={"code": acc.code()[0], "device": "Pixel"}).json()["token"]

        assert c.get("/api/status", headers={"X-FSTrack-Token": token}).status_code == 200
        c.cookies.set("fstrack_token", token)
        assert c.get("/").status_code == 200 and c.get("/api/phone/hello").json()["paired"] is True
        with c.websocket_connect("/ws/live") as ws:
            assert "telemetry" in ws.receive_json()
        # Pairing admin is for the PC only, paired or not.
        assert c.get("/api/phone").status_code == 403
        assert c.post("/api/phone/code").status_code == 403

        c.cookies.clear()
        with pytest.raises(WebSocketDisconnect), c.websocket_connect("/ws/live") as ws:
            ws.receive_json()
        acc.set_enabled(False)
        assert c.get("/api/phone/hello").status_code == 503


def test_admin_api_only_from_this_pc(tmp_path):
    app, acc, phone = paired(tmp_path)
    phone.set_enabled = lambda on: acc.set_enabled(on)  # no real listener in this test
    local = TestClient(app, client=("127.0.0.1", 50000))
    st = local.get("/api/phone").json()
    assert st["enabled"] and len(st["code"]) == 6 and st["devices"] == []
    assert local.post("/api/phone/code").json()["code"] != ""
    token = local.post("/api/phone/pair", json={"code": local.get("/api/phone").json()["code"], "device": "Pixel"}).json()
    dev = local.get("/api/phone").json()["devices"]
    assert [d["name"] for d in dev] == ["Pixel"] and "token_sha256" not in dev[0]
    assert local.delete(f"/api/phone/devices/{dev[0]['id']}").json()["devices"] == []
    assert local.delete("/api/phone/devices/zzz").status_code == 404
    assert not acc.check(token["token"])
    assert local.put("/api/phone", json={"enabled": False}).json()["enabled"] is False
    assert "code" not in local.get("/api/phone").json()

    remote = TestClient(app, client=("192.168.1.50", 50000))  # e.g. FSTrack started with --host 0.0.0.0
    assert remote.get("/api/phone").status_code == 403
    assert remote.put("/api/phone", json={"enabled": True}).status_code == 403


def free_port():
    """A port free for both TCP and UDP. Windows reserves whole blocks of ports for one or the other, and hands
    out free ones in order, so they're tried at random."""
    for _ in range(50):
        port = random.randrange(20000, 60000)
        try:
            with socket.socket() as s, socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as u:
                s.bind(("127.0.0.1", port))
                u.bind(("127.0.0.1", port))
        except OSError:
            continue
        return port
    raise RuntimeError("no free port")


def test_listener_and_discovery(tmp_path):
    app, acc, _ = paired(tmp_path)
    port = free_port()
    phone = PhoneServer(acc, port=port, host="127.0.0.1")
    phone.attach(app)
    try:
        phone.start()
        assert phone.listening and phone.state()["port"] == port
        with pytest.raises(urllib.error.HTTPError) as e:
            urllib.request.urlopen(f"http://127.0.0.1:{port}/api/status", timeout=5)
        assert e.value.code == 401
        token = acc.pair(acc.code()[0], "Pixel")["token"]
        req = urllib.request.Request(f"http://127.0.0.1:{port}/api/status", headers={"X-FSTrack-Token": token})
        assert "telemetry" in json.load(urllib.request.urlopen(req, timeout=5))

        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as gone:  # asks, then leaves before the answer
            gone.sendto(DISCOVERY_REQUEST, ("127.0.0.1", port))
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as u:
            u.settimeout(3)
            u.sendto(b"hello?", ("127.0.0.1", port))  # anything else gets no answer
            u.sendto(DISCOVERY_REQUEST, ("127.0.0.1", port))
            reply = json.loads(u.recvfrom(512)[0])  # the responder survived the phone that left
        assert reply == {"app": "fstrack", "id": acc.server_id, "name": "SIMPC", "port": port,
                         "version": reply["version"]}

        busy = PhoneServer(acc, port=port, host="127.0.0.1")
        busy.attach(app)
        busy.start()
        assert not busy.listening and "in use" in busy.error
    finally:
        phone.stop()
    assert not phone.listening
