import hashlib
import io
import json
import time

import pytest

from fstrack.updater import Updater, cleanup_after_update, is_newer, parse_version

NEW_EXE = b"MZ" + b"\x90" * 5000


def test_version_compare():
    assert parse_version("v1.2.3") == (1, 2, 3)
    assert is_newer("v0.2.0", "0.1.0")
    assert is_newer("0.10.0", "0.9.9")
    assert is_newer("v1.0", "0.9")
    assert not is_newer("v0.1.0", "0.1.0")
    assert not is_newer("v0.1", "0.1.0")
    assert not is_newer("v0.0.9", "0.1.0")
    assert not is_newer("garbage", "0.1.0")


class FakeResponse(io.BytesIO):
    def __init__(self, data: bytes):
        super().__init__(data)
        self.headers = {"Content-Length": str(len(data))}


def fake_github(tag="v0.2.0", exe=NEW_EXE, digest=None, size=None):
    release = {
        "tag_name": tag,
        "html_url": f"https://github.com/hjman65/FSTrack/releases/tag/{tag}",
        "assets": [{
            "name": "FSTrack.exe",
            "browser_download_url": "https://example.invalid/FSTrack.exe",
            "size": len(exe) if size is None else size,
            "digest": "sha256:" + (digest or hashlib.sha256(exe).hexdigest()),
        }],
    }

    def get(url, timeout=15.0):
        if url.endswith("/releases/latest"):
            return FakeResponse(json.dumps(release).encode())
        return FakeResponse(exe)

    return get


def make_updater(tmp_path, monkeypatch, **gh):
    exe = tmp_path / "FSTrack.exe"
    exe.write_bytes(b"MZ old version")
    calls = {"spawn": [], "exit": 0}
    u = Updater(
        current="0.1.0",
        exe_path=exe,
        frozen=True,
        windows=True,
        restart_args=["--sim", "xplane"],
        spawn=lambda path, args: calls["spawn"].append((path, args)),
        exit_process=lambda: calls.__setitem__("exit", calls["exit"] + 1),
        http_get=fake_github(**gh),
    )
    return u, exe, calls


def run_install(u, calls):
    u._done = False
    original_exit = u._exit
    u._exit = lambda: (original_exit(), setattr(u, "_done", True))
    u.start_install()
    deadline = time.time() + 5
    while time.time() < deadline and not u._done and u.state()["status"] != "failed":
        time.sleep(0.02)


def test_check_finds_newer_release(tmp_path, monkeypatch):
    u, _, _ = make_updater(tmp_path, monkeypatch)
    s = u.check()
    assert s["available"] and s["latest"] == "0.2.0" and s["can_self_update"]
    assert s["notes_url"].endswith("/v0.2.0")


def test_check_same_version(tmp_path, monkeypatch):
    u, _, _ = make_updater(tmp_path, monkeypatch, tag="v0.1.0")
    assert not u.check()["available"]


def test_check_offline(tmp_path, monkeypatch):
    u, _, _ = make_updater(tmp_path, monkeypatch)

    def boom(url, timeout=15.0):
        raise OSError("no network")

    u._get = boom
    s = u.check()
    assert not s["available"] and "no network" in s["error"] and s["status"] == "idle"


def test_install_swaps_exe_and_restarts(tmp_path, monkeypatch):
    u, exe, calls = make_updater(tmp_path, monkeypatch)
    u.check()
    run_install(u, calls)
    assert u.state()["status"] == "restarting"
    assert exe.read_bytes() == NEW_EXE
    assert (tmp_path / "FSTrack.exe.old").read_bytes() == b"MZ old version"
    assert calls["spawn"] == [(exe.resolve(), ["--sim", "xplane", "--after-update"])]
    assert calls["exit"] == 1
    cleanup_after_update(exe)
    assert not (tmp_path / "FSTrack.exe.old").exists()


@pytest.mark.parametrize("gh,err", [
    ({"digest": "0" * 64}, "checksum"),
    ({"size": 123}, "expected 123 bytes"),
    ({"exe": b"<html>not an exe</html>"}, "not a Windows program"),
])
def test_bad_download_keeps_old_exe(tmp_path, monkeypatch, gh, err):
    u, exe, calls = make_updater(tmp_path, monkeypatch, **gh)
    u.check()
    run_install(u, calls)
    s = u.state()
    assert s["status"] == "failed" and err in s["error"]
    assert exe.read_bytes() == b"MZ old version"
    assert not (tmp_path / "FSTrack.exe.new").exists()
    assert calls["spawn"] == [] and calls["exit"] == 0


def test_source_install_cannot_self_update(tmp_path):
    u = Updater(current="0.1.0", exe_path=tmp_path / "python", frozen=False, http_get=fake_github())
    s = u.check()
    assert s["available"] and not s["can_self_update"]
    with pytest.raises(RuntimeError):
        u.start_install()
