# FSTrack

A live moving map and automatic logbook for flight simulators.

- **Microsoft Flight Simulator 2020 / 2024**, through SimConnect
- **X-Plane 12** (and 11), through X-Plane's built-in UDP data output. No plugin is needed.

FSTrack is a desktop app that runs on the same PC as your sim. While you fly it shows
your aircraft, its trail and live instruments. It also records each flight in your logbook on its own.

## Features

- **Live map** with dark, street and satellite layers, a follow-aircraft mode and an instrument strip
  (ALT, AGL, IAS, GS, V/S, HDG).
- **Automatic logbook.** FSTrack detects block off, takeoff, touchdown and block on without any button
  presses:
  - Departure and arrival airports come from the nearest airport in the public-domain
    [OurAirports](https://ourairports.com/data/) data, which is downloaded once.
  - It records block time, air time, distance flown and max altitude.
  - It records the **landing rate**, ignoring bounces and counting touch-and-goes.
  - Each flight keeps a recorded track. You can replay it on the map, colour-coded by altitude, with
    an altitude profile.
  - You can export any flight as GeoJSON.
- **Some edge cases are handled.** Pausing the sim doesn't break timers. Moving the aircraft in the sim
  (a teleport) ends the current flight. A taxi that never takes off is thrown away. A flight that ends
  in the air, for example when the sim crashes or you quit mid-flight, is saved as *incomplete*.

## Map, weather and airport diagrams

Everything on the map is free and needs no API key or account. Use the layers button (top right)
to switch maps and overlays on and off. FSTrack remembers your choices.

**Base maps**

| Map       | Source                                                                |
|-----------|-----------------------------------------------------------------------|
| Dark      | OpenStreetMap, with colours inverted                                  |
| Streets   | OpenStreetMap                                                         |
| Terrain   | OpenTopoMap                                                           |
| Satellite | Esri World Imagery                                                    |

**Traffic**

There are two traffic overlays, each with its own switch in the layers menu. Turn on either one or
both. If you fly on VATSIM, its pilots usually appear in your sim as well, so you may see them in
both layers.

The **Sim traffic** overlay (amber) is on by default. It shows the other aircraft in your sim, within about 100 nm: AI traffic,
multiplayer pilots, and traffic that add-ons put into the sim, such as SayIntentions.AI traffic
and Skynet pilots. Each aircraft is labelled with its callsign and altitude. Labels hide when you
zoom out. Click an aircraft for its type, registration, speed and vertical speed. Positions update
once a second.

- **MSFS:** every aircraft and helicopter within 108 nm, through SimConnect. The callsign is
  the one MSFS shows above the aircraft: airline and flight number, or else the ATC ID.
- **X-Plane:** up to 24 aircraft from X-Plane's TCAS traffic list, which AI traffic and
  traffic plugins fill in.

FSTrack reads this traffic from your own sim, not from the internet.

The **VATSIM pilots** overlay (green) is off by default. It shows everyone connected to
[VATSIM](https://vatsim.net) in the area you're viewing, from VATSIM's public data feed. It works
without a sim running. Click a pilot for their name, aircraft type, departure and arrival, flight rules,
speed and squawk. FSTrack fetches the feed at most every 15 seconds, which is how often VATSIM
updates it, and only while this overlay is on. Pilots are shown with the name they use on VATSIM.
VATSIM IDs are not shown.

The **VATSIM ATC** overlay is off by default. It shows who is controlling on VATSIM right now,
worldwide:

- **Centre and FSS:** the FIR or sector they control, outlined in teal, labelled with
  callsign and frequency.
- **Approach and departure:** the approach area, outlined in indigo. Where no boundary is
  published, FSTrack draws a dashed 30 nm circle round the airport.
- **Clearance, ground, tower and ATIS:** a badge on the airport with a letter for each one
  online: **C**, **G**, **T** and **A**.

Click an area, a label or a badge for each position's frequency and how long it's been online,
plus the controller's info or the full ATIS text. ATC refreshes every 30 seconds while the overlay
is on. Controllers are shown with the name they use on VATSIM, as other VATSIM maps do. VATSIM IDs
are not shown.

The airspace boundaries come from VATSIM's
[VATSpy data project](https://github.com/vatsimnetwork/vatspy-data-project) and
[SimAware TRACON project](https://github.com/vatsimnetwork/simaware-tracon-project), both
licensed CC BY-SA 4.0. FSTrack downloads them from GitHub the first time you turn on the
overlay, about 5 MB. It keeps them in its data folder and refreshes them once a week.

**Live weather overlays**

- **Weather radar** from [RainViewer](https://www.rainviewer.com), updated every 5 minutes. Free
  radar images stop at zoom level 7, so radar looks blurrier when you zoom in further.
- **METARs**, with stations coloured by flight category: VFR, MVFR, IFR or LIFR. Hover over a
  station to read the full report. Data comes from NOAA's
  [aviationweather.gov](https://aviationweather.gov).
- **SIGMETs and AIRMETs**: US and international, drawn as areas on the map. Click one for the full
  text.

**Airport diagrams**

When you zoom in on an airport (zoom 13 and closer), FSTrack draws its diagram from
[OpenStreetMap](https://www.openstreetmap.org):

- aprons and terminals
- taxiways, with sign-style taxiway names
- hold-short lines
- gate and stand numbers, from zoom 16

A basic diagram (aprons, taxiways with their names, gate numbers) appears within about a second,
from [OpenFreeMap](https://openfreemap.org)'s map tiles. Meanwhile FSTrack fetches the full diagram,
with terminals, hold-short lines and stands, from OpenStreetMap's Overpass servers in the background.
These servers are often busy, so this can take a few minutes. The map switches to the full diagram
once it arrives. Diagrams are cached for 30 days.

Diagrams for your SimBrief departure, destination and alternate are fetched as soon as you import
the plan, so they're ready when you get there.

How much detail you see depends on how well that airport is mapped in OpenStreetMap. Big airports
are usually very detailed.

## SimBrief

1. Open **Settings** and enter your SimBrief username or Pilot ID. You can find the Pilot ID on
   simbrief.com under Account Settings.
2. Plan your flight on SimBrief. **New on SimBrief** opens the planner pre-filled with your current
   airport and aircraft.
3. On the **Flight plan** tab, click **Import from SimBrief**.

You then get:

- **The route on the live map**, with waypoints labelled when you zoom in.
- **Live progress:** the next waypoint with its distance and ETA, distance and ETA to your
  destination, and distance to top of descent. An **Off route** warning appears if you're more than
  5 nm off course; it stays quiet near the airports, where radar vectors are normal.
- **Briefing cards** for departure and arrival: the METAR, runways with the planned runway
  highlighted, and frequencies.
- **The full OFP** inside FSTrack, plus a link to SimBrief's PDF.
- **Plan vs actual in the logbook.** A flight that departs from the plan's origin is linked to the
  plan. Its logbook entry compares planned and actual block time, air time, fuel used, distance and
  destination, and draws the planned route under the flown track.

At zoom level 11 and closer, the map also draws runways for every airport, using OurAirports data.

## Download (Windows)

Download **FSTrack.exe** from the [Releases page](https://github.com/hjman65/FSTrack/releases) and
double-click it. You don't need to install Python. FSTrack opens in its own window; close the
window to stop it. If you start it again while it's already running, it opens another window on
the running copy.

The window uses Microsoft Edge WebView2, which comes with Windows 10 and 11. If it's missing,
FSTrack opens the map in your browser instead. You can get WebView2 from
<https://developer.microsoft.com/microsoft-edge/webview2/>.

FSTrack writes a log to `%LOCALAPPDATA%\FSTrack\fstrack.log`. **Settings → Open data folder** takes
you there, along with your logbook.

Windows SmartScreen may warn about an unrecognised app, because the exe isn't code-signed.
Click **More info → Run anyway**.

## Run from source (Windows)

1. Install [Python 3.10+](https://www.python.org/downloads/) and tick **"Add python.exe to PATH"**.
2. In this folder, run:

   ```bat
   pip install -e .
   fstrack
   ```

3. The FSTrack window opens. Start MSFS or X-Plane. FSTrack finds whichever sim
   is running and connects to it on its own.

To try FSTrack without a sim, run `fstrack --sim demo`. It flies a sped-up Seattle → Portland hop.

### X-Plane setup

X-Plane accepts UDP data requests on port **49000** out of the box. If FSTrack can't connect, open
**Settings → Network** in X-Plane and make sure incoming UDP traffic is accepted on port 49000.

### MSFS setup

No setup is needed. FSTrack uses the [Python-SimConnect](https://pypi.org/project/SimConnect/) package,
which comes with `SimConnect.dll`.

## Options

```text
fstrack [--sim auto|msfs|xplane|demo] [--port 8787] [--host 127.0.0.1]
        [--xplane-host HOST] [--xplane-port 49000] [--data-dir DIR]
        [--browser | --no-window] [-v]
```

- `--browser` opens the map in your web browser instead of the app window.
- `--no-window` only runs the server, with no window or browser. Open <http://localhost:8787>
  yourself.

- `--host 0.0.0.0` lets you open the map from a tablet or phone on your network, at
  `http://<pc-ip>:8787`.
- The logbook (`logbook.db`, which is SQLite) and the airport data are stored in
  `%LOCALAPPDATA%\FSTrack` by default.

## How a flight is detected

| Phase    | Starts when                                                        |
|----------|--------------------------------------------------------------------|
| Taxi out | On the ground and moving faster than 5 kt (this is the block off)  |
| Airborne | Off the ground and faster than 40 kt or higher than 20 ft AGL      |
| Landed   | Back on the ground; the landing rate is the worst sink rate over the last 1.5 s |
| Complete | Stopped with engines off for 5 s, or stopped for 3 min with engines on |

## Development

```bash
pip install -e ".[dev]"
pytest
```

To build the exe yourself on Windows, run `pip install pyinstaller` and then
`pyinstaller packaging/fstrack.spec`. The result is `dist\FSTrack.exe`. GitHub Actions builds and
smoke-tests it on every push to `main`. Pushing a `v*` tag attaches the exe to a GitHub Release.

The code is laid out like this:

- `fstrack/sources/` holds one connector per sim (`msfs.py`, `xplane.py`, `demo.py`), each producing
  normalised `Telemetry`.
- `fstrack/tracker.py` is the flight-phase state machine that writes to the logbook.
- `fstrack/logbook.py` is SQLite storage.
- `fstrack/server.py` is the FastAPI REST API, plus the `/ws/live` WebSocket feed.
- `fstrack/static/` is the web UI, built with Leaflet and plain JS.
