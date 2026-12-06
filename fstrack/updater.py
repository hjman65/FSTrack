"""Self-update from GitHub Releases.

Checks https://api.github.com/repos/<repo>/releases/latest for a newer version.
When running as the packaged Windows exe, it can download the new FSTrack.exe,
verify it, swap it in for the running exe and restart:

    FSTrack.exe      -> FSTrack.exe.old   (Windows allows renaming a running exe)
    FSTrack.exe.new  -> FSTrack.exe
    start the new FSTrack.exe, exit; the new one deletes FSTrack.exe.old on start.

When running from source it only reports the update and links to the release.
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
import re
import subprocess
import sys
import threading
import time
import urllib.request
from pathlib import Path
from typing import Callable

from . import __version__

log = logging.getLogger(__name__)

REPO = "hjman65/FSTrack"
ASSET_NAME = "FSTrack.exe"
CHECK_INTERVAL_S = 6 * 3600
USER_AGENT = f"FSTrack/{__version__}"


def parse_version(v: str) -> tuple[int, ...]:
    """'v1.2.3' -> (1, 2, 3). Anything after the numbers (e.g. '-beta') is ignored."""
    m = re.match(r"v?(\d+(?:\.\d+)*)", v.strip())
    return tuple(int(x) for x in m.group(1).split(".")) if m else (0,)


def is_newer(latest: str, current: str) -> bool:
    a, b = parse_version(latest), parse_version(current)
    n = max(len(a), len(b))
    return a + (0,) * (n - len(a)) > b + (0,) * (n - len(b))


def _http_get(url: str, timeout: float = 15.0):
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Accept": "application/vnd.github+json"})
    return urllib.request.urlopen(req, timeout=timeout)  # noqa: S310 - fixed https URLs


def _default_spawn(exe: Path, args: list[str]) -> None:
    env = dict(os.environ)
    # Tell the PyInstaller bootloader this is a new, independent instance, not a child
    # sharing our temporary unpack folder (which is deleted when we exit).
    env["PYINSTALLER_RESET_ENVIRONMENT"] = "1"
    flags = getattr(subprocess, "CREATE_NEW_CONSOLE", 0)
    subprocess.Popen([str(exe), *args], env=env, creationflags=flags, close_fds=True)


class Updater:
    def __init__(
        self,
        current: str = __version__,
        repo: str = REPO,
        exe_path: Path | None = None,
        frozen: bool | None = None,
        windows: bool | None = None,
        restart_args: list[str] | None = None,
        spawn: Callable[[Path, list[str]], None] = _default_spawn,
        exit_process: Callable[[], None] = lambda: os._exit(0),
        http_get: Callable = _http_get,
    ):
        self.current = current
        self.repo = repo
        self.frozen = getattr(sys, "frozen", False) if frozen is None else frozen
        self.windows = os.name == "nt" if windows is None else windows
        self.exe_path = Path(exe_path or sys.executable).resolve()
        self.restart_args = restart_args or []
        self._spawn = spawn
        self._exit = exit_process
        self._get = http_get
        self.lock = threading.Lock()
        self.release: dict | None = None  # info about the newest release, if newer than us
        self.checked_at: float | None = None
        self.error: str | None = None
        self.status = "idle"  # idle | checking | downloading | restarting | failed
        self.progress = 0.0
        self._stop = threading.Event()

    # ------------------------------------------------------------------ info
    @property
    def can_self_update(self) -> bool:
        return self.frozen and self.windows and os.access(self.exe_path.parent, os.W_OK)

    def state(self) -> dict:
        with self.lock:
            return {
                "current": self.current,
                "available": self.release is not None,
                "latest": self.release["version"] if self.release else None,
                "notes_url": self.release["notes_url"] if self.release else None,
                "can_self_update": self.can_self_update and bool(self.release and self.release.get("asset_url")),
                "status": self.status,
                "progress": round(self.progress, 3),
                "error": self.error,
                "checked_at": self.checked_at,
            }

    # ----------------------------------------------------------------- check
    def start_background_checks(self) -> None:
        def loop():
            while not self._stop.is_set():
                self.check()
                self._stop.wait(CHECK_INTERVAL_S)

        threading.Thread(target=loop, name="update-check", daemon=True).start()

    def stop(self) -> None:
        self._stop.set()

    def check(self) -> dict:
        with self.lock:
            busy = self.status in ("downloading", "restarting")
            if not busy:
                self.status = "checking"
        if busy:
            return self.state()
        try:
            with self._get(f"https://api.github.com/repos/{self.repo}/releases/latest") as r:
                data = json.load(r)
            tag = data.get("tag_name") or ""
            asset = next((a for a in data.get("assets", []) if a.get("name") == ASSET_NAME), None)
            release = None
            if is_newer(tag, self.current):
                release = {
                    "version": tag.lstrip("v"),
                    "notes_url": data.get("html_url"),
                    "asset_url": asset.get("browser_download_url") if asset else None,
                    "size": asset.get("size") if asset else None,
                    # GitHub publishes "sha256:<hex>" for release assets.
                    "sha256": (asset.get("digest") or "").removeprefix("sha256:") if asset else "",
                }
            with self.lock:
                self.release, self.error, self.status = release, None, "idle"
                self.checked_at = time.time()
            if release:
                log.info("Update available: FSTrack %s (you have %s)", release["version"], self.current)
        except Exception as exc:  # noqa: BLE001 - offline, rate limited, etc.
            log.debug("Update check failed: %s", exc)
            msg = f"Couldn't check for updates: {exc}"
            if getattr(exc, "code", None) == 404:
                msg = ("Couldn't check for updates: no public releases found. "
                       "If the GitHub repo is private, download new versions from GitHub yourself.")
            with self.lock:
                self.error, self.status = msg, "idle"
                self.checked_at = time.time()
        return self.state()

    # --------------------------------------------------------------- install
    def start_install(self) -> None:
        """Begin download + swap + restart in the background. Raises if not possible."""
        with self.lock:
            if not self.can_self_update:
                raise RuntimeError("This copy of FSTrack can't update itself; download the new version instead.")
            if not self.release or not self.release.get("asset_url"):
                raise RuntimeError("No update available.")
            if self.status in ("downloading", "restarting"):
                raise RuntimeError("Update already in progress.")
            self.status, self.progress, self.error = "downloading", 0.0, None
            release = dict(self.release)
        threading.Thread(target=self._install, args=(release,), name="updater", daemon=True).start()

    def _fail(self, msg: str) -> None:
        log.error("Update failed: %s", msg)
        with self.lock:
            self.status, self.error = "failed", msg

    def _install(self, release: dict) -> None:
        exe = self.exe_path
        new = exe.with_name(exe.name + ".new")
        old = exe.with_name(exe.name + ".old")
        try:
            self._download(release, new)
        except Exception as exc:  # noqa: BLE001
            new.unlink(missing_ok=True)
            self._fail(f"Download failed: {exc}")
            return

        with self.lock:
            self.status = "restarting"
        try:
            old.unlink(missing_ok=True)
            exe.rename(old)
        except OSError as exc:
            new.unlink(missing_ok=True)
            self._fail(f"Couldn't replace FSTrack.exe: {exc}")
            return
        try:
            new.rename(exe)
        except OSError as exc:
            old.rename(exe)  # put the working version back
            self._fail(f"Couldn't install the new FSTrack.exe: {exc}")
            return

        log.info("Updated to %s, restarting...", release["version"])
        try:
            self._spawn(exe, [*self.restart_args, "--after-update"])
        except OSError as exc:
            self._fail(f"Installed, but couldn't restart. Please start FSTrack again. ({exc})")
            return
        time.sleep(0.5)  # let the "restarting" state reach the browser
        self._exit()

    def _download(self, release: dict, dest: Path) -> None:
        sha = hashlib.sha256()
        size = 0
        expected = release.get("size") or 0
        with self._get(release["asset_url"], timeout=60) as r, dest.open("wb") as f:
            total = expected or int(r.headers.get("Content-Length") or 0)
            while chunk := r.read(256 * 1024):
                f.write(chunk)
                sha.update(chunk)
                size += len(chunk)
                if total:
                    with self.lock:
                        self.progress = min(1.0, size / total)
        if expected and size != expected:
            raise ValueError(f"expected {expected} bytes, got {size}")
        if release.get("sha256") and sha.hexdigest() != release["sha256"].lower():
            raise ValueError("checksum mismatch, the download may be corrupted")
        with dest.open("rb") as f:
            if f.read(2) != b"MZ":
                raise ValueError("downloaded file is not a Windows program")


def cleanup_after_update(exe_path: Path | None = None) -> None:
    """Delete FSTrack.exe.old left by a previous update (retrying while it's still running)."""
    exe = Path(exe_path or sys.executable).resolve()
    old = exe.with_name(exe.name + ".old")
    for _ in range(20):
        try:
            old.unlink(missing_ok=True)
            return
        except OSError:
            time.sleep(0.5)
