"""Entry point: `fstrack`, `python -m fstrack`, or FSTrack.exe.

By default FSTrack opens in its own desktop window. `--browser` opens it in the
web browser instead, and `--no-window` just runs the server (for a tablet, or
for automated tests). Whatever the mode, other devices can still open the map at
http://<this-pc>:8787 when started with `--host 0.0.0.0`.
"""

from __future__ import annotations

import argparse
import json
import logging
import logging.handlers
import os
import socket
import sys
import threading
import time
import urllib.request
import webbrowser
from pathlib import Path

import uvicorn

from . import __version__, desktop
from .airports import AirportDB
from .diagrams import DiagramStore
from .discord import DiscordPresence
from .logbook import Logbook
from .phone import PhoneAccess, PhoneServer
from .plan import PlanManager, Settings
from .server import create_app
from .service import TrackerService
from .sources import make_sources, msfs
from .tracker import FlightTracker
from .updater import Updater, cleanup_after_update
from .vatsim import Vatsim
from .vatsim_atc import AirspaceData, VatsimATC

log = logging.getLogger("fstrack")


def default_data_dir() -> Path:
    base = os.environ.get("LOCALAPPDATA") or os.environ.get("XDG_DATA_HOME") or Path.home() / ".local" / "share"
    return Path(base) / "FSTrack"


def setup_logging(data_dir: Path, verbose: bool) -> Path:
    """Log to a file in the data folder (the windowed app has no console), and to the console if there is one."""
    # A windowed exe has no stdout/stderr; give libraries somewhere harmless to write.
    if sys.stdout is None:
        sys.stdout = open(os.devnull, "w")  # noqa: SIM115
    if sys.stderr is None:
        sys.stderr = open(os.devnull, "w")  # noqa: SIM115
    log_file = data_dir / "fstrack.log"
    handlers: list[logging.Handler] = [
        logging.handlers.RotatingFileHandler(log_file, maxBytes=1_000_000, backupCount=3, encoding="utf-8"),
    ]
    if sys.stderr is not None and getattr(sys.stderr, "name", "") != os.devnull:
        handlers.append(logging.StreamHandler())
    logging.basicConfig(level=logging.DEBUG if verbose else logging.INFO, handlers=handlers, force=True,
                        format="%(asctime)s %(levelname)-7s %(name)s: %(message)s", datefmt="%H:%M:%S")
    return log_file


def port_free(host: str, port: int) -> bool:
    """Could FSTrack's server listen on this port right now?"""
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        # Match what the server does: on Linux/macOS, connections closed a moment ago
        # (TIME_WAIT) don't stop a new listener. On Windows SO_REUSEADDR would also let us
        # share a port another program is listening on, so it stays off there.
        if sys.platform != "win32":
            s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            s.bind((host, port))
            return True
        except OSError:
            return False


def wait_for_port(host: str, port: int, timeout: float = 20.0) -> bool:
    """After a self-update the old instance may still be releasing the port."""
    deadline = time.time() + timeout
    while time.time() < deadline:
        if port_free(host, port):
            return True
        time.sleep(0.5)
    return False


def fstrack_running_at(url: str) -> bool:
    """Is another FSTrack already serving this address?"""
    try:
        with urllib.request.urlopen(url + "api/status", timeout=2) as r:  # noqa: S310 - our own localhost URL
            return "version" in json.load(r)
    except Exception:  # noqa: BLE001
        return False


def show_error(message: str) -> None:
    """Make a startup failure visible even without a console window."""
    log.error(message)
    if sys.platform == "win32" and getattr(sys, "frozen", False):
        import ctypes

        ctypes.windll.user32.MessageBoxW(None, message, "FSTrack", 0x10)  # MB_ICONERROR
    else:
        print(message, file=sys.stderr)


def parse_args(argv: list[str]) -> argparse.Namespace:
    p = argparse.ArgumentParser(prog="fstrack", description="Live moving map and logbook for MSFS and X-Plane")
    p.add_argument("--sim", choices=["auto", "msfs", "xplane", "demo"], default="auto",
                   help="which simulator to connect to (default: auto-detect)")
    p.add_argument("--host", default="127.0.0.1", help="server address (use 0.0.0.0 to view from a tablet)")
    p.add_argument("--port", type=int, default=8787, help="server port (default 8787)")
    p.add_argument("--phone-port", type=int, default=0,
                   help="network port for the FSTrack Android app (default: --port + 1)")
    p.add_argument("--xplane-host", default="127.0.0.1", help="machine running X-Plane")
    p.add_argument("--xplane-port", type=int, default=49000, help="X-Plane UDP port (default 49000)")
    p.add_argument("--demo-speed", type=float, default=10.0, help="time compression for --sim demo (default 10x)")
    p.add_argument("--data-dir", type=Path, default=default_data_dir(), help="where the logbook is stored")
    mode = p.add_mutually_exclusive_group()
    mode.add_argument("--browser", action="store_true", help="open in the web browser instead of FSTrack's own window")
    mode.add_argument("--no-window", "--no-browser", dest="no_window", action="store_true",
                      help="run the server only; open the map yourself (e.g. from a tablet)")
    p.add_argument("--no-update-check", action="store_true", help="don't check GitHub for new versions")
    p.add_argument("--after-update", action="store_true", help=argparse.SUPPRESS)
    p.add_argument("-v", "--verbose", action="store_true")
    p.add_argument("--version", action="version", version=f"FSTrack {__version__}")
    return p.parse_args(argv)


def main(argv: list[str] | None = None) -> None:
    argv = sys.argv[1:] if argv is None else argv
    args = parse_args(argv)
    args.data_dir.mkdir(parents=True, exist_ok=True)
    log_file = setup_logging(args.data_dir, args.verbose)
    try:
        run(args, argv, log_file)
    except SystemExit:
        raise
    except Exception as exc:  # noqa: BLE001
        log.exception("FSTrack crashed")
        show_error(f"FSTrack couldn't start:\n\n{exc}\n\nDetails are in {log_file}")
        sys.exit(1)


def run(args: argparse.Namespace, argv: list[str], log_file: Path) -> None:
    mode = "server" if args.no_window else "browser" if args.browser or not desktop.AVAILABLE else "window"
    url = f"http://{'localhost' if args.host in ('127.0.0.1', '0.0.0.0') else args.host}:{args.port}/"

    log.info("FSTrack %s starting (%s mode): data in %s, map at %s", __version__, mode, args.data_dir, url)
    log.info("MSFS support: %s", "available" if msfs.AVAILABLE else "unavailable (SimConnect needs Windows)")
    log.info("Window support: %s", "available" if desktop.AVAILABLE else f"unavailable ({desktop.IMPORT_ERROR})")

    # Already running (e.g. FSTrack launched twice): show that one instead of failing.
    if args.after_update:
        log.info("Updated to FSTrack %s", __version__)
        wait_for_port(args.host, args.port)
    elif not port_free(args.host, args.port):
        if fstrack_running_at(url):
            log.info("FSTrack is already running at %s", url)
            if mode == "window":
                desktop.run_window(url, args.data_dir)
            elif mode == "browser":
                webbrowser.open(url)
            return
        raise RuntimeError(f"Port {args.port} is in use by another program. Start FSTrack with --port to pick another.")

    logbook = Logbook(args.data_dir / "logbook.db")
    airports = AirportDB(args.data_dir / "airports.csv")
    airports.load_async()
    settings = Settings(args.data_dir / "settings.json")
    plans = PlanManager(args.data_dir, settings)
    sources = make_sources(args.sim, args.xplane_host, args.xplane_port, args.demo_speed)
    service = TrackerService(sources, FlightTracker(logbook, airports, plans), plans)
    # Restart with the same options after a self-update.
    updater = Updater(restart_args=[a for a in argv if a != "--after-update"])
    if updater.frozen:
        threading.Thread(target=cleanup_after_update, daemon=True).start()
    if not args.no_update_check:
        updater.start_background_checks()
    diagrams = DiagramStore(args.data_dir / "diagrams", airports)
    vatsim = Vatsim()
    vatsim.record_in_background(lambda: settings.get()["vatsim_record"])
    vatsim_atc = VatsimATC(vatsim, AirspaceData(args.data_dir / "vatsim"))
    phone = PhoneServer(PhoneAccess(args.data_dir / "phone.json"), args.phone_port or args.port + 1)
    app = create_app(service, logbook, updater, plans, settings, airports, diagrams=diagrams,
                     vatsim=vatsim, vatsim_atc=vatsim_atc, phone=phone,
                     discord=DiscordPresence(service, settings))
    phone.attach(app)
    if phone.access.enabled:
        phone.start()

    # log_config=None: uvicorn logs through our handlers (the log file), not its own console ones.
    server = uvicorn.Server(uvicorn.Config(app, host=args.host, port=args.port, log_level="warning", log_config=None))

    if mode != "window":
        if mode == "browser" and not args.after_update:  # after an update the open tab reconnects by itself
            threading.Timer(1.5, webbrowser.open, args=(url,)).start()
        server.run()
        return

    thread = threading.Thread(target=server.run, name="server", daemon=True)
    thread.start()
    deadline = time.time() + 20
    while not server.started:
        if not thread.is_alive() or time.time() > deadline:
            raise RuntimeError(f"FSTrack's server didn't start. See {log_file}")
        time.sleep(0.05)
    desktop.run_window(url, args.data_dir)  # blocks until the window is closed
    log.info("Window closed, shutting down")
    server.should_exit = True  # runs the shutdown steps: the current flight is closed out properly
    thread.join(timeout=10)


if __name__ == "__main__":
    main()
