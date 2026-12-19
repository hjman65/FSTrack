import json
import random
import socket
import urllib.error
import urllib.request

import pytest
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from fstrack.logbook import Logbook
from fstrack.phone import DISCOVERY_REQUEST, MAX_ATTEMPTS, PairError, PhoneAccess, PhoneGate, PhoneServer, flight_brief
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
        assert c.get("/api/brief").status_code == 401
        brief = c.get("/api/brief", headers={"X-FSTrack-Token": token}).json()
        assert brief["phase"] == "idle" and brief["events"] == [] and brief["left_s"] is None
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


PLAN = {"ofp_id": "123", "callsign": "ASA42", "origin": "KSEA", "destination": "KPDX",
        "est_air_s": 2400, "est_block_s": 3600, "taxi_in_s": 300, "sched_out": 900.0, "sched_in": 4500.0}


def snap(phase, **kw):
    return {"connected": True, "sim": "X-Plane", "telemetry": kw.pop("telemetry", {"ground_speed_kt": 420}),
            "flight": {"phase": phase, "flight_id": 7, "plan_id": "123", "takeoff": 1000.0, "dep_ident": "KSEA",
                       **kw.pop("flight", {})},
            "plan": kw.pop("plan", PLAN), "progress": kw.pop("progress", None), "events": kw.pop("events", [])}


def test_flight_brief_for_notifications():
    pr = {"total_nm": 200.0, "to_go_nm": 50.0, "tod_nm": 70.0, "dest_eta": 99999.0}
    b = flight_brief(snap("airborne", progress=pr, events=[
        {"seq": 1, "event": "block_off", "t": 1}, {"seq": 2, "event": "takeoff", "t": 2},
        {"seq": 3, "event": "touchdown:142", "t": 3}, {"seq": 4, "event": "bounce", "t": 4}]), now=2000.0)
    assert (b["callsign"], b["origin"], b["destination"]) == ("ASA42", "KSEA", "KPDX")
    assert b["progress"] == 0.75
    assert b["left_s"] == 2400 * 0.25 + 300  # the plan's pace for the last quarter, plus taxi in
    assert b["tod_in_s"] == 600  # 70 nm at 420 kt
    assert b["events"] == [{"seq": 2, "event": "takeoff", "ago_s": 1998}, {"seq": 3, "event": "touchdown:142", "ago_s": 1997}]
    assert b["boot"] and b["boot"] == flight_brief(snap("idle"), 0)["boot"]

    # Past the top of descent, or crawling: no time to it.
    assert flight_brief(snap("airborne", progress={**pr, "tod_nm": None}), 2000.0)["tod_in_s"] is None
    assert flight_brief(snap("airborne", progress=pr, telemetry={"ground_speed_kt": 20}), 2000.0)["tod_in_s"] is None

    # A plan for some other flight isn't used.
    other = flight_brief(snap("airborne", progress=pr, flight={"plan_id": "999"}), 2000.0)
    assert other["destination"] is None and other["left_s"] is None and other["progress"] is None
    assert other["origin"] == "KSEA"

    # No plan: no time left or progress, until landed.
    assert flight_brief(snap("taxi_out", plan=None), 2000.0)["progress"] == 0.0
    landed = flight_brief(snap("landed", plan=None, flight={"landing_vs_fpm": -142}), 2000.0)
    assert landed["progress"] == 1.0 and landed["left_s"] is None and landed["landing_vs_fpm"] == -142

    # Plan without its times, or without a schedule: the ground-speed ETA, like the Live card.
    eta = flight_brief(snap("airborne", progress={**pr, "dest_eta": 2900.0}, plan={**PLAN, "est_air_s": None}), 2000.0)
    assert eta["left_s"] == 900
    unscheduled = {**PLAN, "sched_out": None, "sched_in": None}
    assert flight_brief(snap("airborne", progress={**pr, "dest_eta": 2900.0}, plan=unscheduled), 2000.0)["left_s"] == 900
