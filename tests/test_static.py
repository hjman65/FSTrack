"""Syntax-check the map's JavaScript with Node.js (`node --check` parses without running).

Skipped locally when Node isn't installed. On CI (GitHub sets CI=true; its runners have
Node) a missing Node is a failure, so the check can't silently stop running.
"""

import os
import shutil
import subprocess
from pathlib import Path

import pytest

STATIC = Path(__file__).resolve().parent.parent / "fstrack" / "static"
SCRIPTS = sorted(p for p in STATIC.glob("*.js"))


def node() -> str:
    exe = shutil.which("node")
    if exe is None and (Path.home() / ".local" / "bin" / "node").exists():  # user install, not on PATH
        exe = str(Path.home() / ".local" / "bin" / "node")
    if exe is None:
        if os.environ.get("CI"):
            pytest.fail("Node.js is needed on CI to check the JavaScript")
        pytest.skip("Node.js not installed")
    return exe


def test_there_are_scripts_to_check():
    assert [p.name for p in SCRIPTS] == ["app.js"]


@pytest.mark.parametrize("script", SCRIPTS, ids=lambda p: p.name)
def test_javascript_syntax(script):
    r = subprocess.run([node(), "--check", str(script)], capture_output=True, text=True, timeout=60)
    assert r.returncode == 0, r.stderr
