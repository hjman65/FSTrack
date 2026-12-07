"""Common interface every simulator connector implements."""

from __future__ import annotations

from abc import ABC, abstractmethod

from ..models import Telemetry, TrafficAircraft


class SimSource(ABC):
    name: str = "base"
    label: str = "Simulator"

    @abstractmethod
    def connect(self) -> bool:
        """Try to attach to the simulator. Return True on success; never raise."""

    @abstractmethod
    def read(self) -> Telemetry | None:
        """Return the latest telemetry, or None if nothing new arrived.

        Raise ConnectionError when the simulator has gone away.
        """

    @abstractmethod
    def close(self) -> None:
        """Release the connection. Safe to call more than once."""

    def traffic(self) -> list[TrafficAircraft] | None:
        """Other aircraft in the sim, or None if this sim can't report them.

        Called about once a second while connected. Must not raise ConnectionError for
        traffic problems: losing traffic should never drop the connection.
        """
        return None
