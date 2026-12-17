# FSTrack

Live moving map and automatic logbook for MSFS 2020/2024 and X-Plane 11/12. A Python (FastAPI) server
with a plain-JS Leaflet page, shipped as a Windows exe that runs on the sim PC, plus an Android app.
`README.md` describes what every feature does for the user; `ROADMAP.md` has what's next.

## Commands

```bash
.venv/bin/python -m pytest -q                       # all tests, about 10 s
.venv/bin/python -m pytest -q tests/test_taxi.py    # one file
.venv/bin/python -m fstrack --sim demo --no-window --no-update-check --port 8799 --data-dir <temp dir>
(cd cloud/vatsim-recorder && npm test)              # only when the recorder changes; CI doesn't run it
```

- No sim can be reached from the Linux dev machine. Test with `--sim demo` (a sped-up KSEA-KPDX flight)
  and say plainly when something could only be checked in a real sim.
- `node`, `gh` and `chrome-headless` may be in `~/.local/bin` without being on PATH.
- The Windows exe and the Android app are built by GitHub Actions, not here.

## Where things are

Most modules start with a docstring explaining how they work and why. Read it before changing one.

| Area | Files |
|---|---|
| Start-up, window, self-update | `fstrack/__main__.py`, `desktop.py`, `updater.py` |
| Sim connectors, all producing `Telemetry` (`models.py`) | `fstrack/sources/` |
| Sim polling thread, flight phases, storage | `service.py` -> `tracker.py` -> `logbook.py` (SQLite) |
| Hangar, importing flights, logbook backup | `hangar.py`, `importer.py`, `backup.py` |
| HTTP API and `/ws/live` | `server.py` |
| Settings, SimBrief plan, route progress | `plan.py`, `simbrief.py`, `route.py` |
| VATSIM pilots, ATC, flight paths | `vatsim.py`, `vatsim_atc.py`, `trails.py`, `navdata.py`, `faa.py` |
| Airports, diagrams, taxi paths | `airports.py`, `diagrams.py`, `vector_tiles.py`, `taxi.py` |
| Weather | `weather.py`, `gfs.py` |
| SayIntentions, Discord | `sayintentions.py`, `discord.py` |
| Phone pairing; the API when there's no PC | `phone.py`; `standalone.py` |
| Web page | `fstrack/static/index.html`, `style.css`, `js/` (one file per area; the first line says what's in it) |
| Android app (Kotlin) | `android/` |
| 24/7 VATSIM recorder (Cloudflare Worker) | `cloud/vatsim-recorder/` |

To find the right script, run `head -qn1 fstrack/static/js/*.js` and open only the ones you need.

## Things that are easy to break

- **The phone runs this code too.** Without a PC, the Android app serves the same page and answers `/api`
  from `standalone.py`. A new map endpoint in `server.py` usually needs a matching route there and a case
  in `tests/test_standalone.py`. `standalone.py` and everything it imports must use only the standard
  library and work on Python 3.12.
- **The date line.** Routes, trails and aircraft must be drawn on the same copy of the world. This has
  caused several bugs: check map drawing with a Pacific flight (KSLC-RJTT, PHNL-RJTT).
- **The flight in progress must survive** sim stalls, pauses and FSTrack restarts. Don't end a flight or
  cut its line because data stopped for a while.
- **Existing logbooks must keep working.** New `flights` columns must also be added to `MIGRATIONS` in
  `logbook.py`.
- **VATSIM pilots are drawn about 40 s behind on purpose**, along their real reported path. Don't
  replace this with predicted positions. VATSIM has no position-history API.
- **The VATSIM recorder is on Cloudflare's free plan**: 10 ms CPU per Worker call (so the work happens in
  the Durable Object) and 100,000 rows written a day.
- **The scripts in `static/js/` share one set of names and load in the order `index.html` lists them.** A
  function can use anything from any file once the page has loaded, but code that runs while it loads can
  only use files listed above it. What contacts the server at start-up goes in `start.js`, which is last.
- **Keep the map smooth.** No CSS `filter` over the map or anything large that moves with it: the dark map did
  that and it halved the frame rate. Change the tiles once as they arrive instead (`DarkTiles` in `map.js`).
- **New static files:** add a new script to `index.html` too. `pyproject.toml` lists the static folders to
  package.

## Conventions

- Plain JS with no framework or build step. Avoid new dependencies, in Python and Android too.
- Data sources are free and need no key, except SayIntentions' optional developer key. Use public APIs
  only, never another tracker's private ones. Cache, and only download while the feature is in use.
- New tests must not touch the network: pass in a fake fetcher or clock, as most existing tests do.
- Escape outside text (callsigns, ATIS, imported files) with `esc()` before putting it in HTML.
- Text the user sees is short, plain English. Comments explain why, not what.
- Scope is the map and the logbook. No accounts or online sharing unless asked.
- The Android app without a PC is a map: VATSIM, weather, airports (with SayIntentions' ATIS and
  frequencies) and the SimBrief plan. Build new map features for it too. The dashboard, live flight, logbook and hangar are only for when it's connected to a
  PC, which must keep working and show the live aircraft.

## Finishing a change

1. Add or update tests, and run the full suite.
2. For anything visible, run the demo and look at a screenshot, at phone width too if the layout changed.
3. Update `README.md` if what the user sees changed, and `ROADMAP.md` if an item is done.

## Releasing (only when asked)

1. Bump `__version__` in `fstrack/__init__.py`, the only place the version is set. New features raise the
   middle number, fixes the last.
2. Commit to `main` as `What changed, in plain words (vX.Y.Z)`, with a bullet list in the body.
3. Push `main`, then push the tag `vX.Y.Z`. CI checks the tag against the version, then builds, tests
   and publishes `FSTrack.exe` and `FSTrack.apk`. Installed copies update themselves from that release,
   so a bad one reaches users.
4. Watch the run and confirm that both files are on the release.

This repository is public. Never commit keys, tokens or personal data. Never regenerate the Android signing
key or change its secrets: phones could no longer update the app.
