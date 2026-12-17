"""Syntax-check the map's JavaScript with Node.js (`node --check` parses without running).

Skipped locally when Node isn't installed. On CI (GitHub sets CI=true; its runners have
Node) a missing Node is a failure, so the check can't silently stop running.
"""

import os
import re
import shutil
import subprocess
from pathlib import Path

import pytest

STATIC = Path(__file__).resolve().parent.parent / "fstrack" / "static"
SCRIPTS = sorted(STATIC.glob("js/*.js"))


def node() -> str:
    exe = shutil.which("node")
    if exe is None and (Path.home() / ".local" / "bin" / "node").exists():  # user install, not on PATH
        exe = str(Path.home() / ".local" / "bin" / "node")
    if exe is None:
        if os.environ.get("CI"):
            pytest.fail("Node.js is needed on CI to check the JavaScript")
        pytest.skip("Node.js not installed")
    return exe


def in_page() -> list[str]:
    """The page's own scripts, in the order it loads them."""
    return re.findall(r'<script src="static/(?!vendor/)([^"]+)"', (STATIC / "index.html").read_text(encoding="utf-8"))


def test_the_page_loads_every_script_once():
    assert SCRIPTS and sorted(in_page()) == [f"js/{p.name}" for p in SCRIPTS]
    assert in_page()[0] == "js/helpers.js" and in_page()[-1] == "js/start.js"


def test_scripts_dont_share_names(tmp_path):
    """They all share one set of names: the same const in two files stops the second from loading."""
    page = tmp_path / "page.js"
    page.write_text("\n".join((STATIC / s).read_text(encoding="utf-8") for s in in_page()), encoding="utf-8")
    r = subprocess.run([node(), "--check", str(page)], capture_output=True, text=True, timeout=60)
    assert r.returncode == 0, r.stderr


@pytest.mark.parametrize("script", SCRIPTS, ids=lambda p: p.name)
def test_javascript_syntax(script):
    r = subprocess.run([node(), "--check", str(script)], capture_output=True, text=True, timeout=60)
    assert r.returncode == 0, r.stderr
