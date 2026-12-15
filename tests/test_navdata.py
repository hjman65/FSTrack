from fstrack.navdata import NavData, parse_coord

FIX = """I
1200 Version - data cycle 2311, build 20231101, metadata FixXP1200.
 47.500000000 -122.800000000  HAWKZ ENRT K1 2105430
 46.800000000 -122.700000000  MIDLE ENRT K1 2105430
 40.000000000   10.000000000  MIDLE ENRT LI 2105430
99
"""
NAV = """I
1200 Version - data cycle 2311, build 20231101, metadata NavXP1200.
3  47.43538889 -122.30961111    354 11680 130   19.0 SEA  ENRT K1 SEATTLE VORTAC
3  47.68000000 -122.52000000    100 11450 130   19.0 BTG  ENRT K1 BATTLE GROUND VORTAC
3  45.95000000 -122.90000000    100 11450 130   19.0 OED  ENRT K1 MEDFORD VORTAC
12 47.43538889 -122.30961111    354 11680 130    0.0 SEA  ENRT K1 SEATTLE DME
99
"""
AWY = """I
1100 Version - data cycle 2311, build 20231101, metadata AwyXP1100.
BTG K1 3 MIDLE K1 11 N 2 180 450 J1-J5
MIDLE K1 11 OED K1 3 N 2 180 450 J1
99
"""
SEA = {"ident": "KSEA", "lat": 47.45, "lon": -122.31}
PDX = {"ident": "KPDX", "lat": 45.59, "lon": -122.60}


def xplane(tmp_path):
    d = tmp_path / "Custom Data"
    d.mkdir()
    (d / "earth_fix.dat").write_text(FIX)
    (d / "earth_nav.dat").write_text(NAV)
    (d / "earth_awy.dat").write_text(AWY)
    return NavData(tmp_path, nav_dirs=[d], download=False)


def idents(r):
    return [p["ident"] for p in r["points"]]


def test_coordinates_in_routes():
    assert parse_coord("31N030W") == (31, -30)
    assert parse_coord("5530N02000W") == (55.5, -20)
    assert parse_coord("5530N") == (55, -30)  # ARINC: 55N 030W
    assert parse_coord("55N30") == (55, -130)  # ARINC: 55N 130W
    assert parse_coord("5020E") == (50, 20)
    assert parse_coord("BTG") is None and parse_coord("N0450F350") is None


def test_airway_is_followed_through_its_fixes(tmp_path):
    nav = xplane(tmp_path)
    r = nav.route("N0450F350 BTG J1 OED", SEA, PDX)
    assert idents(r) == ["KSEA", "BTG", "MIDLE", "OED", "KPDX"]
    midle = r["points"][2]
    assert (midle["lat"], midle["lon"]) == (46.8, -122.7)  # the one on J1, not the one in Italy
    assert midle["via"] == "J1"
    assert r["unplaced"] == []


def test_unknown_parts_are_left_out(tmp_path):
    nav = xplane(tmp_path)
    r = nav.route("HAWKZ7 BTG DCT NOWHR DCT 46N122W OED", SEA, PDX)
    assert idents(r) == ["KSEA", "HAWKZ", "BTG", "46N122W", "OED", "KPDX"]
    assert r["unplaced"] == ["NOWHR"]


def test_same_name_far_away_is_not_used(tmp_path):
    nav = xplane(tmp_path)
    nav.load()
    nav.pos.pop(("MIDLE", "K1"))
    nav.by_ident["MIDLE"] = [("MIDLE", "LI")]
    r = nav.route("BTG MIDLE OED", SEA, PDX)
    assert idents(r) == ["KSEA", "BTG", "OED", "KPDX"]
    assert r["unplaced"] == ["MIDLE"]


def test_no_navigation_data_still_draws_airports_and_coordinates(tmp_path):
    nav = NavData(tmp_path, nav_dirs=[], download=False)
    r = nav.route("DCT 46N122W DCT", SEA, PDX)
    assert idents(r) == ["KSEA", "46N122W", "KPDX"]


def test_same_name_on_another_continent_is_not_used_on_a_long_flight(tmp_path):
    nav = NavData(tmp_path, nav_dirs=[], download=False)
    nav.load()
    nav._add("FARFX", "CA", 62.0, -112.0)  # within reach of a flight this long, but nowhere near its route
    tpe, lax = {"ident": "RCTP", "lat": 25.08, "lon": 121.23}, {"ident": "KLAX", "lat": 33.94, "lon": -118.41}
    r = nav.route("FARFX 39N160E 41N170E 41N160W", tpe, lax)
    assert idents(r) == ["RCTP", "39N160E", "41N170E", "41N160W", "KLAX"]
    assert r["unplaced"] == ["FARFX"]


def test_an_airway_is_not_taken_for_a_beacon_of_the_same_name(tmp_path):
    nav = NavData(tmp_path, nav_dirs=[], download=False)
    nav.load()
    nav._add("BTG", "US", 45.75, -122.59)
    nav._add("A1", "US", 46.5, -122.5)
    assert idents(nav.route("BTG A1 46N122W", SEA, PDX)) == ["KSEA", "BTG", "46N122W", "KPDX"]
