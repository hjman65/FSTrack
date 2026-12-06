"""Command-line entry point: `fstrack` or `python -m fstrack`."""

from __future__ import annotations

import argparse
import logging
import os
import socket
import sys
import threading
import time
import webbrowser
from pathlib import Path

import uvicorn

from . import __version__
from .airports import AirportDB
from .diagrams import DiagramStore
from .logbook import Logbook
from .plan import PlanManager, Settings
from .server import create_app
from .service import TrackerService
from .sources import make_sources, msfs
from .tracker import FlightTracker
from .updater import Updater, cleanup_after_update


def default_data_dir() -> Path:
    base = os.environ.get("LOCALAPPDATA") or os.environ.get("XDG_DATA_HOME") or Path.home() / ".local" / "share"
    return Path(base) / "FSTrack"


def wait_for_port(host: str, port: int, timeout: float = 20.0) -> None:
    """After a self-update the old instance may still be releasing the port."""
    deadline = time.time() + timeout
    while time.time() < deadline:
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            try:
                s.bind((host, port))
                return
            except OSError:
                time.sleep(0.5)


def main(argv: list[str] | None = None) -> None:
    p = argparse.ArgumentParser(prog="fstrack", description="Live moving map and logbook for MSFS and X-Plane")
    p.add_argument("--sim", choices=["auto", "msfs", "xplane", "demo"], default="auto",
                   help="which simulator to connect to (default: auto-detect)")
    p.add_argument("--host", default="127.0.0.1", help="web UI address (use 0.0.0.0 to view from a tablet)")
    p.add_argument("--port", type=int, default=8787, help="web UI port (default 8787)")
    p.add_argument("--xplane-host", default="127.0.0.1", help="machine running X-Plane")
    p.add_argument("--xplane-port", type=int, default=49000, help="X-Plane UDP port (default 49000)")
    p.add_argument("--demo-speed", type=float, default=10.0, help="time compression for --sim demo (default 10x)")
    p.add_argument("--data-dir", type=Path, default=default_data_dir(), help="where the logbook is stored")
    p.add_argument("--no-browser", action="store_true", help="don't open the map in a browser")
    p.add_argument("--no-update-check", action="store_true", help="don't check GitHub for new versions")
    p.add_argument("--after-update", action="store_true", help=argparse.SUPPRESS)
    p.add_argument("-v", "--verbose", action="store_true")
    p.add_argument("--version", action="version", version=f"FSTrack {__version__}")
    argv = sys.argv[1:] if argv is None else argv
    args = p.parse_args(argv)

    logging.basicConfig(level=logging.DEBUG if args.verbose else logging.INFO,
                        format="%(asctime)s %(levelname)-7s %(name)s: %(message)s", datefmt="%H:%M:%S")

    args.data_dir.mkdir(parents=True, exist_ok=True)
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
    app = create_app(service, logbook, updater, plans, settings, airports, diagrams=diagrams)

    url = f"http://{'localhost' if args.host in ('127.0.0.1', '0.0.0.0') else args.host}:{args.port}/"
    log = logging.getLogger("fstrack")
    log.info("FSTrack %s: data in %s, map at %s", __version__, args.data_dir, url)
    log.info("MSFS support: %s", "available" if msfs.AVAILABLE else "unavailable (SimConnect needs Windows)")
    if args.after_update:
        log.info("Updated to FSTrack %s", __version__)
        wait_for_port(args.host, args.port)
    elif not args.no_browser:  # after an update the open browser tab reconnects on its own
        threading.Timer(1.5, webbrowser.open, args=(url,)).start()
    uvicorn.run(app, host=args.host, port=args.port, log_level="warning")


if __name__ == "__main__":
    main()
