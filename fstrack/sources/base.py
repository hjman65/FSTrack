"""Common interface every simulator connector implements."""

from __future__ import annotations

from abc import ABC, abstractmethod

from ..models import Telemetry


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
