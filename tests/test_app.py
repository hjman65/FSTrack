"""Startup modes: desktop window, browser, server-only, and a second launch."""

import json
import logging
import socket
import threading
import time
import urllib.request

import pytest

from fstrack import __main__ as entry
from fstrack import desktop


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


@pytest.fixture(autouse=True)
def restore_logging():
    yield
    logging.basicConfig(handlers=[logging.NullHandler()], force=True)


def base_args(tmp_path, port):
    return ["--sim", "demo", "--port", str(port), "--data-dir", str(tmp_path), "--no-update-check"]


def test_window_mode_runs_server_until_window_closes(tmp_path, monkeypatch):
    port = free_port()
    seen = {}

    def fake_window(url, data_dir, title="FSTrack"):
        # The server must already be up when the window opens.
        with urllib.request.urlopen(url + "api/status", timeout=5) as r:
            seen["status"] = json.load(r)
        seen["url"], seen["data_dir"] = url, data_dir

    monkeypatch.setattr(desktop, "AVAILABLE", True)
    monkeypatch.setattr(desktop, "run_window", fake_window)
    t0 = time.time()
    entry.main(base_args(tmp_path, port))
    assert seen["url"] == f"http://localhost:{port}/" and seen["data_dir"] == tmp_path
    assert seen["status"]["version"]
    assert time.time() - t0 < 15
    assert entry.port_free("127.0.0.1", port)  # server shut down with the window
    text = (tmp_path / "fstrack.log").read_text()
    assert "window mode" in text and "Window closed" in text


def test_falls_back_to_browser_without_window_support(tmp_path, monkeypatch):
    monkeypatch.setattr(desktop, "AVAILABLE", False)
    opened = []
    monkeypatch.setattr(entry.webbrowser, "open", lambda url: opened.append(url))
    monkeypatch.setattr(entry.uvicorn.Server, "run", lambda self: None)
    monkeypatch.setattr(entry.threading, "Timer", lambda delay, fn, args: type("T", (), {"start": lambda s: fn(*args)})())
    entry.main(base_args(tmp_path, free_port()))
    assert len(opened) == 1
    assert "browser mode" in (tmp_path / "fstrack.log").read_text()


def test_second_launch_shows_the_running_instance(tmp_path, monkeypatch):
    port = free_port()
    monkeypatch.setattr(desktop, "AVAILABLE", True)
    first = threading.Thread(target=entry.main, args=(base_args(tmp_path / "a", port) + ["--no-window"],), daemon=True)
    first.start()
    deadline = time.time() + 15
    while not entry.fstrack_running_at(f"http://localhost:{port}/"):
        assert time.time() < deadline, "first instance didn't start"
        time.sleep(0.1)

    windows = []
    monkeypatch.setattr(desktop, "run_window", lambda url, data_dir, title="FSTrack": windows.append(url))
    entry.main(base_args(tmp_path / "b", port))
    assert windows == [f"http://localhost:{port}/"]
    assert "already running" in (tmp_path / "b" / "fstrack.log").read_text()


def test_port_taken_by_another_program(tmp_path, monkeypatch):
    errors = []
    monkeypatch.setattr(entry, "show_error", lambda msg: errors.append(msg))
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        s.listen()
        port = s.getsockname()[1]
        with pytest.raises(SystemExit):
            entry.main(base_args(tmp_path, port) + ["--no-window"])
    assert "in use by another program" in errors[0]


def test_js_api_only_opens_web_links(tmp_path, monkeypatch):
    opened = []
    monkeypatch.setattr(desktop.webbrowser, "open", lambda url: opened.append(url))
    api = desktop.JsApi(tmp_path)
    assert api.open_url("https://www.simbrief.com/system/dispatch.php")
    assert not api.open_url("file:///C:/Windows/System32/calc.exe")
    assert not api.open_url("javascript:alert(1)")
    assert opened == ["https://www.simbrief.com/system/dispatch.php"]


def test_window_geometry_is_sanitised(tmp_path):
    f = tmp_path / "window.json"
    assert desktop._load_geometry(f) == {"width": 1400, "height": 900}
    f.write_text(json.dumps({"width": 300, "height": 200, "x": 50, "y": 60}))
    assert desktop._load_geometry(f) == {"width": 900, "height": 600, "x": 50, "y": 60}
    f.write_text(json.dumps({"width": 1200, "height": 800, "x": -99999, "y": 0}))
    assert desktop._load_geometry(f) == {"width": 1200, "height": 800}
    f.write_text("not json")
    assert desktop._load_geometry(f)["width"] == 1400
