"""Simulator connectors."""

from .base import SimSource
from .demo import DemoSource
from .msfs import MSFSSource
from .xplane import XPlaneSource

__all__ = ["SimSource", "DemoSource", "MSFSSource", "XPlaneSource", "make_sources"]


def make_sources(
    sim: str, xplane_host: str = "127.0.0.1", xplane_port: int = 49000, demo_speed: float = 10.0
) -> list[SimSource]:
    """Build the connectors to try for a --sim choice: auto, msfs, xplane or demo."""
    if sim == "demo":
        return [DemoSource(speed=demo_speed)]
    if sim == "msfs":
        return [MSFSSource()]
    if sim == "xplane":
        return [XPlaneSource(xplane_host, xplane_port)]
    return [MSFSSource(), XPlaneSource(xplane_host, xplane_port)]
