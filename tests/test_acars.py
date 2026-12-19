import pytest
from fastapi.testclient import TestClient

from fstrack.acars import BUSY_FOR_S, URL, WATCH_FOR_S, Datalink, readable
from fstrack.logbook import Logbook
from fstrack.phone import flight_brief
from fstrack.server import create_app
from fstrack.service import TrackerService
from fstrack.tracker import FlightTracker


class Net:
    """SayIntentions' datalink: records what's sent, and answers polls from a queue."""

    def __init__(self):
        self.sent = []
        self.inbox = []
        self.fail = None

    def __call__(self, url, fields, timeout=15.0):
        assert url == URL
        self.sent.append(fields)
        if self.fail:
            return self.fail
        if fields["type"] == "poll":
            items, self.inbox = self.inbox, []
            return "ok " + " ".join(items)
        return "ok"


class Clock:
    def __init__(self):
        self.t = 1000.0

    def __call__(self):
        return self.t


def link(key="ACCOUNTKEY"):
    net, clock = Net(), Clock()
    d = Datalink(logon=lambda: key, post=net, clock=clock, rand=lambda a, b: 60.0)
    d._start = lambda: None  # no thread: the tests call tick()
    return d, net, clock


def test_pdc_request_and_clearance():
    d, net, clock = link()
    st = d.request_pdc("asa42", "b738", "ksea", "kpdx", "n 12", "c")
    assert net.sent == [{"logon": "ACCOUNTKEY", "from": "ASA42", "to": "KSEA", "type": "telex",
                         "packet": "REQUEST PREDEP CLEARANCE ASA42 B738 TO KPDX AT KSEA STAND N12 ATIS C"}]
    assert st["waiting"] and st["listening"] and st["station"] == "KSEA"

    d.tick()
    assert len(net.sent) == 1  # not yet: the first poll is 20 s after the request
    clock.t += 20
    d.tick()
    assert net.sent[-1] == {"logon": "ACCOUNTKEY", "from": "ASA42", "to": "SERVER", "type": "poll", "packet": ""}
    assert d.state()["waiting"]

    net.inbox = ["{KSEA cpdlc {/data2/7//WU/CLD 1402 KSEA PDC 001 @ASA42@ CLRD TO @KPDX@ OFF @16L@ VIA @SUMMA1@\nSQUAWK @4321@}}",
                 "{SERVER telex {not for people}}", "{KSEA position {X}}"]
    clock.t += 20
    d.tick()
    st = d.state()
    assert not st["waiting"]
    assert [(m["from"], m["kind"]) for m in st["messages"]] == [("KSEA", "cpdlc"), ("SERVER", "telex")]
    clr = st["messages"][0]
    assert clr["text"] == "CLD 1402 KSEA PDC 001 ASA42 CLRD TO KPDX OFF 16L VIA SUMMA1\nSQUAWK 4321"
    assert clr["answers"] == ["WILCO", "UNABLE", "STANDBY"] and clr["answered"] is None

    with pytest.raises(ValueError, match="can't be answered"):
        d.reply(clr["id"], "ROGER")
    d.reply(clr["id"], "wilco")
    assert net.sent[-1]["to"] == "KSEA" and net.sent[-1]["type"] == "cpdlc" and net.sent[-1]["packet"] == "/data2/1/7/N/WILCO"
    assert d.state()["messages"][0]["answered"] == "WILCO"
    with pytest.raises(ValueError, match="Already answered"):
        d.reply(clr["id"], "UNABLE")
    with pytest.raises(KeyError):
        d.reply(99, "WILCO")


def test_polls_less_often_then_stops():
    d, net, clock = link()
    d.request_pdc("ASA42", "B738", "KSEA", "KPDX")
    times = []
    while clock.t < 1000 + WATCH_FOR_S + 200:
        clock.t += 1
        n = len(net.sent)
        d.tick()
        if len(net.sent) > n:
            times.append(clock.t - 1000)
    busy = [t for t in times if t <= BUSY_FOR_S]
    assert busy == list(range(20, BUSY_FOR_S + 1, 20))  # every 20 s for 5 minutes after the request
    assert {b - a for a, b in zip(busy[-1:] + times[len(busy):], times[len(busy):])} == {60}  # then once a minute
    assert times[-1] <= WATCH_FOR_S and not d.state()["listening"]


def test_errors():
    d, net, _ = link(key="")
    with pytest.raises(ValueError, match="Start a SayIntentions flight"):
        d.request_pdc("ASA42", "B738", "KSEA", "KPDX")
    d, net, _ = link()
    for args, msg in ((("A", "B738", "KSEA", "KPDX"), "callsign"), (("ASA42", "B738", "SEA", "KPDX"), "ICAO"),
                      (("ASA42", "BOEING737", "KSEA", "KPDX"), "type"), (("ASA42", "B738", "KSEA", "KPDX", "", "7"), "letter")):
        with pytest.raises(ValueError, match=msg):
            d.request_pdc(*args)
    assert net.sent == []
    net.fail = "error {callsign already in use}"
    with pytest.raises(ValueError, match="callsign already in use"):
        d.request_pdc("ASA42", "B738", "KSEA", "KPDX")
    assert d.state()["error"].endswith("callsign already in use") and d.state()["request"] is None


def test_telex_to_atc():
    d, net, clock = link()
    st = d.send_telex("asa42", "kzse", "  request   climb fl360 ")
    assert net.sent == [{"logon": "ACCOUNTKEY", "from": "ASA42", "to": "KZSE", "type": "telex", "packet": "REQUEST CLIMB FL360"}]
    assert st["sent"] == "REQUEST CLIMB FL360" and st["to"] == "KZSE" and st["listening"] and st["request"] is None
    net.inbox = ["{KZSE telex {CLIMB AND MAINTAIN FL360}}"]
    clock.t += 20
    d.tick()
    assert [(m["from"], m["text"]) for m in d.state()["messages"]] == [("KZSE", "CLIMB AND MAINTAIN FL360")]

    # A PDC for the same flight keeps that; a new callsign starts afresh.
    d.request_pdc("ASA42", "B738", "KSEA", "KPDX")
    assert len(d.state()["messages"]) == 1
    d.send_telex("ASA43", "KSEA", "HELLO")
    assert d.state()["messages"] == [] and d.state()["request"] is None and d.state()["callsign"] == "ASA43"

    for args, msg in ((("A", "KSEA", "HI"), "callsign"), (("ASA42", "K", "HI"), "who it's for"), (("ASA42", "KSEA", "  "), "empty")):
        with pytest.raises(ValueError, match=msg):
            d.send_telex(*args)


def test_readable():
    assert readable("@ASA42@ CLRD  TO @KPDX@\r\nSQUAWK @1234@") == "ASA42 CLRD TO KPDX\nSQUAWK 1234"


def test_api_and_phone_brief():
    d, net, clock = link()
    logbook = Logbook(":memory:")
    app = create_app(TrackerService([], FlightTracker(logbook)), logbook, datalink=d)
    c = TestClient(app)
    assert c.get("/api/acars").json()["request"] is None
    r = c.post("/api/acars/pdc", json={"callsign": "ASA42", "type": "B738", "origin": "KSEA", "dest": "KPDX", "atis": "C"})
    assert r.status_code == 200 and r.json()["waiting"]
    assert c.post("/api/acars/pdc", json={"callsign": "ASA42"}).status_code == 400

    net.inbox = ["{KSEA cpdlc {/data2/7//WU/CLD @ASA42@ CLRD TO @KPDX@}}"]
    clock.t += 20
    d.tick()
    brief = c.get("/api/brief").json()
    msg = brief["datalink"]
    assert brief["datalink_listening"]
    assert msg == [{"id": 1, "from": "KSEA", "text": "CLD ASA42 CLRD TO KPDX", "answers": ["WILCO", "UNABLE", "STANDBY"],
                    "answered": None, "ago_s": 0}]
    assert c.post("/api/acars/reply", json={"id": 1, "answer": "WILCO"}).json()["messages"][0]["answered"] == "WILCO"
    assert c.post("/api/acars/reply", json={"id": 5, "answer": "WILCO"}).status_code == 404
    assert flight_brief({"flight": {}}, 0)["datalink"] == []

    # A telex from the page: the callsign comes from the datalink when the page doesn't send one.
    r = c.post("/api/acars/telex", json={"to": "KSEA", "text": "request taxi"})
    assert r.status_code == 200 and net.sent[-1]["from"] == "ASA42" and net.sent[-1]["packet"] == "REQUEST TAXI"
    assert c.post("/api/acars/telex", json={"to": "KSEA", "text": ""}).status_code == 400
