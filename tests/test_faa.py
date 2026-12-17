import io
import zipfile
from datetime import date

import pytest

from fstrack import faa
from fstrack.navdata import NavData

SEA = {"ident": "KSEA", "lat": 47.45, "lon": -122.31}
PDX = {"ident": "KPDX", "lat": 45.59, "lon": -122.60}
NAV = """NAV_ID,NAV_TYPE,NAV_STATUS,LAT_DECIMAL,LONG_DECIMAL
BTG,VORTAC,OPERATIONAL IFR,45.7478,-122.5915
OLM,VORTAC,OPERATIONAL RESTRICTED,46.9717,-122.9019
TST,VOT,OPERATIONAL IFR,47.0,-122.0
OLD,VOR,SHUTDOWN,47.0,-122.0
"""
FIX = """FIX_ID,LAT_DECIMAL,LONG_DECIMAL
MIDLE,46.4,-122.7
MIDLE,30.0,-90.0
"""
AWY = """AWY_ID,AIRWAY_STRING
V99,OLM MIDLE BTG
"""


class Site:
    """The FAA's server, with the sets published on the days given."""

    def __init__(self, *days):
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
            z.writestr("APT_BASE.csv", bytes(range(256)) * 8000, zipfile.ZIP_STORED)  # 2 MB that isn't needed
            for name, text in (("NAV_BASE.csv", NAV), ("FIX_BASE.csv", FIX), ("AWY_BASE.csv", AWY)):
                z.writestr(name, text)
        self.file, self.days, self.sent, self.asked = buf.getvalue(), days, 0, []

    def __call__(self, url, spec):
        self.asked.append(url)
        if not any(d in url for d in self.days):
            raise OSError("503")
        start, end = spec.split("-")
        part = self.file[int(start):int(end) + 1] if start else self.file[-int(end):]
        self.sent += len(part)
        return part, len(self.file)


def test_cycles():
    assert faa.cycle(date(2026, 11, 26)) == faa.cycle(date(2026, 12, 23)) == date(2026, 11, 26)
    assert faa.cycle(date(2026, 12, 24)) == date(2026, 12, 24)
    assert faa.cycle(date(2026, 11, 25)) == date(2026, 10, 29)


def test_downloads_only_what_it_needs_and_keeps_it(tmp_path):
    site = Site("26_Nov_2026")
    data = faa.load(tmp_path, today=date(2026, 12, 16), get_range=site)
    assert data["cycle"] == "2026-11-26" and data["airways"] == [["V99", ["OLM", "MIDLE", "BTG"]]]
    assert sorted(p[0] for p in data["points"]) == ["BTG", "MIDLE", "MIDLE", "OLM"]  # no test or shut down beacons
    assert site.sent < len(site.file) / 2
    asked = len(site.asked)
    assert faa.load(tmp_path, today=date(2026, 12, 20), get_range=site) == data
    assert len(site.asked) == asked  # from the data folder


def test_new_set_replaces_the_old_one(tmp_path):
    faa.load(tmp_path, today=date(2026, 12, 16), get_range=Site("26_Nov_2026"))
    late = Site("26_Nov_2026")  # the new one isn't up yet: the one it has stays
    assert faa.load(tmp_path, today=date(2026, 12, 25), get_range=late)["cycle"] == "2026-11-26"
    assert len(late.asked) == 1
    assert faa.load(tmp_path, today=date(2026, 12, 25), get_range=Site("24_Dec_2026"))["cycle"] == "2026-12-24"
    assert faa.load(tmp_path, download=False)["cycle"] == "2026-12-24"


def test_the_set_before_when_the_newest_is_missing_and_nothing_offline(tmp_path):
    assert faa.load(tmp_path, today=date(2026, 12, 25), get_range=Site()) is None
    assert faa.load(tmp_path, today=date(2026, 12, 25), get_range=Site("26_Nov_2026"))["cycle"] == "2026-11-26"


def test_a_damaged_file_is_downloaded_again(tmp_path):
    (tmp_path / faa.CACHE).write_bytes(b"\x1f\x8bnot really")
    assert faa.load(tmp_path, today=date(2026, 12, 16), get_range=Site("26_Nov_2026"))["points"]


@pytest.fixture
def nav(tmp_path):
    faa.load(tmp_path, today=date(2026, 12, 16), get_range=Site("26_Nov_2026"))
    (tmp_path / "navaids.csv").write_text("ident,latitude_deg,longitude_deg,iso_country\n"
                                          "BTG,45.7479,-122.5914,US\nA1,46.5,-122.5,XX\nDET,51.3,0.6,GB\n")
    return NavData(tmp_path, nav_dirs=[], download=False)


def test_us_airway_is_followed_without_xplane(nav):
    r = nav.route("OLM V99 BTG", SEA, PDX)
    assert [p["ident"] for p in r["points"]] == ["KSEA", "OLM", "MIDLE", "BTG", "KPDX"]
    assert r["points"][2]["lat"] == 46.4 and r["points"][2]["via"] == "V99"  # not the MIDLE in Louisiana
    assert "FAA 2026-11-26" in r["source"] and "OurAirports" in r["source"]


def test_navaids_elsewhere_come_from_ourairports(nav):
    nav.load()
    assert len(nav.by_ident["BTG"]) == 1  # in both: once is enough
    assert "DET" in nav.by_ident


def test_unknown_airway_abroad_is_not_taken_for_a_beacon(nav):
    r = nav.route("OLM A1 BTG", SEA, PDX)
    assert [p["ident"] for p in r["points"]] == ["KSEA", "OLM", "BTG", "KPDX"]
