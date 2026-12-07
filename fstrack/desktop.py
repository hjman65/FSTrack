"""FSTrack's own desktop window.

Uses pywebview, which on Windows shows the UI in Microsoft Edge WebView2 (built
into Windows 10 and 11). The window talks to FSTrack's local server exactly like
a browser tab would; this module only adds desktop niceties: external links open
in the real browser, settings survive restarts, and the window remembers its size.
"""

from __future__ import annotations

import json
import logging
import os
import subprocess
import sys
import webbrowser
from pathlib import Path

log = logging.getLogger(__name__)

try:
    import webview

    AVAILABLE = True
    IMPORT_ERROR = None
except Exception as exc:  # noqa: BLE001 - not installed, or no GUI toolkit on this system
    webview = None  # type: ignore[assignment]
    AVAILABLE = False
    IMPORT_ERROR = exc

DEFAULT_SIZE = (1400, 900)
MIN_SIZE = (900, 600)


class JsApi:
    """Functions the page can call as window.pywebview.api.<name>(...)."""

    def __init__(self, data_dir: Path):
        self._data_dir = data_dir

    def open_url(self, url: str) -> bool:
        if not isinstance(url, str) or not url.startswith(("https://", "http://")):
            return False
        webbrowser.open(url)
        return True

    def open_data_dir(self) -> bool:
        path = str(self._data_dir)
        try:
            if sys.platform == "win32":
                os.startfile(path)  # noqa: S606 - opens Explorer on our own folder
            elif sys.platform == "darwin":
                subprocess.Popen(["open", path])  # noqa: S603, S607
            else:
                subprocess.Popen(["xdg-open", path])  # noqa: S603, S607
        except OSError as exc:
            log.warning("Couldn't open %s: %s", path, exc)
            return False
        return True


def _load_geometry(path: Path) -> dict:
    try:
        g = json.loads(path.read_text(encoding="utf-8"))
        w, h = int(g["width"]), int(g["height"])
        out = {"width": max(MIN_SIZE[0], w), "height": max(MIN_SIZE[1], h)}
        if "x" in g and "y" in g and -10_000 < int(g["x"]) < 10_000 and -10_000 < int(g["y"]) < 10_000:
            out.update(x=int(g["x"]), y=int(g["y"]))
        return out
    except Exception:  # noqa: BLE001 - first run, or a damaged file
        return {"width": DEFAULT_SIZE[0], "height": DEFAULT_SIZE[1]}


def run_window(url: str, data_dir: Path, title: str = "FSTrack") -> None:
    """Open the FSTrack window and block until the user closes it."""
    if not AVAILABLE:
        raise RuntimeError(f"Desktop window unavailable: {IMPORT_ERROR}")
    for key, value in (("OPEN_EXTERNAL_LINKS_IN_BROWSER", True), ("ALLOW_DOWNLOADS", True)):
        if key in getattr(webview, "settings", {}):
            webview.settings[key] = value

    geometry_file = data_dir / "window.json"
    window = webview.create_window(
        title, url, **_load_geometry(geometry_file), min_size=MIN_SIZE,
        background_color="#0b1220", text_select=True, js_api=JsApi(data_dir),
    )

    def remember_geometry():
        try:
            geometry_file.write_text(json.dumps(
                {"width": window.width, "height": window.height, "x": window.x, "y": window.y}), encoding="utf-8")
        except Exception as exc:  # noqa: BLE001 - never block closing the window
            log.debug("Couldn't save window size: %s", exc)

    def on_loaded(*_):
        log.info("Window opened")

    window.events.loaded += on_loaded
    window.events.closing += remember_geometry
    # private_mode=False + storage_path keep the page's saved settings (map style,
    # overlays) between runs, like a normal browser profile.
    webview.start(private_mode=False, storage_path=str(data_dir / "webview"))
