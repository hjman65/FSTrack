# FSTrack

A live moving map and automatic logbook for flight simulators.

- **Microsoft Flight Simulator 2020 / 2024**, through SimConnect
- **X-Plane 12** (and 11), through X-Plane's built-in UDP data output. No plugin is needed.

FSTrack is a desktop app that runs on the same PC as your sim. While you fly it shows
your aircraft, its trail and live instruments. It also records each flight in your logbook on its own.

## Features

- **Dashboard** with your totals (hours, flights, distance, average touchdown rate), the flight in
  progress with its route and progress, and your recent flights.
- **Route map** on the dashboard and the Live flight page: a still map of your whole flight plan with
  the line you've flown on it. Without a flight plan it shows your aircraft on a map of the world.
- **Live flight page** with the route map, instruments, the flight's phases (taxi, takeoff, climb,
  cruise, descent, landing) with their times, a flown-vs-planned vertical profile and an event list.
- **Live map** with dark, street and satellite layers, a follow-aircraft mode and an instrument strip
  (ALT, AGL, IAS, GS, V/S, HDG). On the map the menu is a strip of icons; the handle
  beside it opens it to show the names, and moves what's on the map over.
- **Minimize what's in the way.** Every card and panel over the map (your flight, the flight plan, a logbook
  flight, the aircraft or airport you clicked) shrinks to one line with the **–** button, and opens again with **+**.
- **Automatic logbook.** FSTrack detects block off, takeoff, touchdown and block on without any button
  presses:
  - Departure and arrival airports come from the nearest airport in the public-domain
    [OurAirports](https://ourairports.com/data/) data, which is downloaded once.
  - It records block time, air time, distance flown and max altitude.
  - It records the **landing rate** and the **touchdown G**, ignoring bounces and counting
    touch-and-goes.
  - The landing rate (and G) is marked on the map at the spot where you touched down, live and on
    flights in the logbook: a yellow dot with a landing plane. Point at it to see the figures.
  - Each flight keeps a recorded track. You can replay it on the map, colour-coded by altitude, with
    an altitude profile.
  - You can export any flight as GeoJSON.
  - The logbook page has search, aircraft, simulator and period filters, hours by month, your most flown
    aircraft, and a Smooth / Normal / Firm / Hard rating for every landing.
- **SayIntentions.AI.** While a SayIntentions flight runs on the PC, FSTrack shows what ATC has given
  you (SID, STAR, runways, gate, squawk, takeoff and landing clearances) on an **ATC** page, whose tab is there only while it runs, and
  your gate on the map. With a personal SayIntentions developer key in Settings (from the **Developer
  Key** page of their pilot portal) you also get the radio transcript, each airport's ATIS and
  frequencies, the frequency for where you are, and **WILCO** for datalink frequency changes. The key and your SayIntentions account key stay
  on the PC and are only sent to SayIntentions.
- **Datalink clearance (PDC).** On the ATC page, **Request clearance** asks SayIntentions ATC for your
  departure clearance by CPDLC, over SayIntentions' own datalink network, logged on with your account key.
  The callsign, type, airports, gate and ATIS letter are filled in from SayIntentions and your SimBrief
  plan; the callsign must be the one SayIntentions knows your flight by. When the clearance comes back
  it's shown there in full, with **WILCO**, **UNABLE** and **STANDBY**, and the phone app notifies you
  with the clearance, which you can answer from the notification. Needs only a SayIntentions flight
  running, no developer key. FSTrack only listens for the answer for 20 minutes after each request.
  **Message to ATC** sends a free-text datalink message (telex) the same way, to the station you name
  (the airport or centre, like KSEA or KZSE); answers show with the clearance.
- **Import from other trackers** (Logbook → Import flights): CSV or JSON exports from Volanta, Little
  Navmap, SimToolkitPro or a spreadsheet. Columns are recognised by their usual names, you see what
  was found before anything is added, and flights already in your logbook are skipped. For each aircraft in
  the file you pick one from your hangar or leave it on auto-detect, which can be wrong. Imported
  flights have no recorded line, so the map shows the great circle between their airports.
- **Only completed flights, if you like** (Settings → Logbook): keep every flight, or only those flown
  from one airport to another, dropping any that start in the air, end early or have an airport
  FSTrack can't name (shown as ????). Flights like that already in the logbook can be removed there too.
- **Back up and restore** (Settings → Logbook): save every flight, its line and flight plan, and your hangar
  to one file, and put it back later or on another PC. Restoring shows what's in the file first, and keeps a
  copy of the logbook it replaces in the data folder, under `backups` (the last five).
- **Hangar** with every aircraft you've flown: hours, flights, distance and landings for each, and a page
  per aircraft with its hours by month, landing ratings, top routes, airports and recent flights.
  Add aircraft yourself before flying them, and edit any of them: its type, registration and a name of your
  own. Editing one changes its flights in the logbook, and later flights too if you leave that ticked, so an
  aircraft the sim names oddly is logged your way from then on.
- **Registrations and photos.** FSTrack logs the tail number of the livery you fly (MSFS `ATC ID`,
  X-Plane `acf_tailnum`) and shows a photo of the real aircraft with that registration, when there is
  one, in the hangar and the flight details. Photos come from [Planespotters.net](https://www.planespotters.net/),
  are loaded by your browser straight from there, and are credited to their photographers with a link.
- **Discord presence** (Settings → Discord, off until you switch it on): your callsign, route, aircraft,
  altitude, distance to go and flight time on your Discord profile while the sim runs. It talks to the
  Discord app on the same PC.
- **Accent colour** of your choice (Settings → Appearance).
- **Android app.** Pair your phone with FSTrack on the PC and watch the live map over Wi‑Fi, with
  notifications for takeoff, landing, top of descent and the time left.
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
| Satellite | Esri World Imagery, with borders and place names from OpenFreeMap     |

**Airports.** Major airports are marked with their ICAO code from a region's size on, and every other airport
with one once you zoom in over its area. Click a code for a card with four tabs:
- **ATC Frequencies**, from SayIntentions.AI, grouped by what each is for (clearance, ground, tower,
  approach...), with the runway or altitudes it covers where SayIntentions gives them.
- **ATIS**, from SayIntentions.AI, written out.
- **VATSIM**: the controllers online now for the airport and the airspace it's in, then UNICOM.
- **VATSIM ATIS**: the text of the ATIS online on VATSIM, if there is one.

The SayIntentions tabs need your developer key in Settings, and a SayIntentions flight run on the PC since
FSTrack started. On the phone without a PC they need no flight, only two keys in its Settings: your developer key
and your account key, both from the SayIntentions pilot portal. Without them the card shows the airport's
published frequencies instead, and says so.

**Traffic**

There are two traffic overlays, each with its own switch in the layers menu. Turn on either one or
both. If you fly on VATSIM, its pilots usually appear in your sim as well, so you may see them in
both layers.

The **Sim traffic** overlay (white) is on by default. It shows the other aircraft in your sim, within about 100 nm: AI traffic,
multiplayer pilots, and traffic that add-ons put into the sim, such as SayIntentions.AI traffic
and Skynet pilots. Each aircraft is labelled with its callsign and altitude. Labels hide when you
zoom out. Click an aircraft for its type, registration, speed and vertical speed. Positions update
once a second.

- **MSFS:** every aircraft and helicopter within 108 nm, through SimConnect. The callsign is
  the one MSFS shows above the aircraft: airline and flight number, or else the ATC ID.
- **X-Plane:** up to 24 aircraft from X-Plane's TCAS traffic list, which AI traffic and
  traffic plugins fill in.

FSTrack reads this traffic from your own sim, not from the internet.

The **VATSIM pilots** overlay (white) is off by default. It shows everyone connected to
[VATSIM](https://vatsim.net) in the area you're viewing, from VATSIM's public data feed. It works
without a sim running. Click a pilot for their name, aircraft type, departure and arrival, flight rules,
speed and squawk. Pilots are shown with the name they use on VATSIM. VATSIM IDs are not shown.

VATSIM publishes each pilot's position only every 15 seconds. To keep pilots moving smoothly,
FSTrack plays them back along the path between their real reported positions. They never move
on a guess, so they always stay on the path they actually flew. The catch is that pilots are
drawn about 40 seconds behind real time: one 15-second update interval, plus the 15 to 20
seconds VATSIM's servers take to make each update available. While this overlay is on, FSTrack
checks for a new update every 3 seconds, which costs almost nothing when there isn't one, so it
adds very little delay of its own.

**Flight paths**

Click any aircraft, in either traffic overlay, to see its card and its flight path. The card shows
under your own flight card, in the same style: callsign and type, departure and arrival, how far
it has flown and has to go (with the time to go at its present speed), a progress line, and its
altitude, speed and vertical speed. Close it with its Close button. A solid line shows where it
has flown, taxi turns included, coloured as the logbook colours a flight: light blue at its lowest
point through to orange at its highest (or at the cruise altitude in a VATSIM pilot's flight plan,
if that's higher). A key in the corner shows the altitudes the colours run between. If FSTrack first saw it in the air, a faint grey dotted line estimates the
part before that, from its departure airport curving into the real path. A VATSIM pilot's **filed
route** is drawn as a thin grey line through its waypoints (named once you zoom in), and the route
text is on the card (click it to see all of it). Waypoints and airways come from X-Plane's navigation
data when X-Plane 11 or 12 is installed on the PC (its Custom Data folder first, where navigation
data updates go). Otherwise, and on the phone without a PC, they come from the FAA's public
[NASR data](https://www.faa.gov/air_traffic/flight_info/aeronav/aero_data/NASR_Subscription/) for the US (about
3 MB, updated every 28 days) and the public-domain OurAirports VORs and NDBs elsewhere, so routes
outside the US show fewer of their waypoints. Coordinates in the route itself (oceanic tracks such as
31N030W) always work. Anything that can't be placed is skipped and the
line runs straight past it. Without a route that could be placed, a dashed grey line leads on to its
arrival airport, until it has landed there. Click anywhere else on the map and the card and lines go
away. Departure and arrival come from the pilot's VATSIM flight plan, or for MSFS's own AI traffic,
from MSFS.
Your own aircraft always has its line behind it, starting afresh with each new flight (as soon as
it's loaded in the sim). It's coloured as the logbook colours a flight: light blue at its lowest
point through to orange at its highest. While you fly, the highest point is your SimBrief plan's
cruise altitude (if the plan starts where you departed) or the highest you've been, whichever is
higher, so without a plan the line's colours shift as you climb.

On the ground, lines follow the airport's taxiways and runways (from the airport diagram): where
two recorded positions are far apart, say a rollout and a turn-off within one minute of
recording, the way between them is found along the taxi network rather than drawn across the
grass.

Neither the sims nor VATSIM keep where an aircraft has been, so it's recorded as it flies:

- **VATSIM pilots:** FSTrack's own recorder, a small service that runs around the clock
  ([cloud/vatsim-recorder](cloud/vatsim-recorder)), keeps every pilot's positions for 20 hours, a
  point a minute. So a pilot's line goes back to their takeoff even if FSTrack wasn't open then.
  From the moment FSTrack sees them, it adds its own, finer recording (every 15 seconds). FSTrack
  also keeps recording in the background with the overlay off, checking about once a minute
  (around 20 MB of downloads an hour). To stop that, untick **Record VATSIM flight paths in the
  background** in Settings.
- **Sim traffic:** recorded from when FSTrack first saw the aircraft.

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

- **Day and night**: the part of the world where it's night now is darkened, with a gradient through
  twilight from sunset to full night (sun 18° below the horizon). It moves as the Earth turns, follows
  real UTC time (not a time set in the sim), and is worked out on your device, with no download. Close
  in it's lighter, so airports stay readable at night. It stands out most on the satellite map.
- **Weather radar** for the whole world, as one layer. Where weather radars reach it's their picture, from
  [RainViewer](https://www.rainviewer.com), updated every 5 minutes (free radar images stop at zoom
  level 7, so it looks blurrier when you zoom in further). Over the oceans and everywhere else it's
  NOAA's global forecast model (GFS): the echo a radar would show now, with snow in its own blues. That
  part is a forecast, on a grid of about 13 km: big weather systems are placed well, single showers
  less so. Rain or snow lighter than 0.25 mm an hour is left out. The forecast has a picture for every hour, and the map blends the ones before and after now.
  No key needed; the forecast is about 7 MB at first, then 2.5 MB an hour, only while the layer is on, and
  isn't saved to disk.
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
3. On the **Flight plan** page, click **Import from SimBrief** (or **Import flight plan** on the dashboard).

You then get:

- **The route on the live map** as a see-through magenta line, with waypoints labelled when you
  zoom in. Top of climb and top of descent (T/C, T/D) are green dots on the line, not waypoints.
- **Live progress:** the next waypoint with its distance and ETA, distance and ETA to your
  destination, and distance to top of descent. Leaving the route (vectors, a shortcut, a hold)
  never affects your flight: progress waits on the leg you left until you're back on the route.
- **Departure and arrival times:** the scheduled off-block and on-block times from the plan next to
  the expected ones, and whether you're **early** or **delayed** and by how much. Until you push
  back, a missed departure time slips with the clock; the arrival follows from how far you've got,
  at the plan's pace for the rest of the flight, plus the planned taxi in. The arrival is in the
  destination's time, with your own time under it.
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

## Android app

Watch your flight on an Android phone or tablet (64-bit, Android 8 or later). Paired with FSTrack on
your PC, the app shows the PC's map over your Wi‑Fi, with your live flight and logbook. You can also
use it on its own.

1. Download **FSTrack.apk** from the [Releases page](https://github.com/hjman65/FSTrack/releases) on
   your phone and open it. Android asks you to allow installing apps from your browser the first time.
2. On the PC, open **Settings** in FSTrack and turn on **Allow phones**. If Windows asks whether
   FSTrack may use the network, allow **private networks**.
3. Open the app. It lists the FSTrack PCs on your Wi‑Fi. Tap yours and enter the 6‑digit pairing
   code shown in FSTrack's Settings. If your PC isn't listed, type the address shown under the code.

From then on the app opens straight to the map, keeps the screen on, and finds the PC again if its
address changes. To remove a phone, use **Remove** next to it in FSTrack's Settings.

**Notifications:** while connected to a PC, the app can tell you when the plane takes off and lands
(with the touchdown rate), half an hour before the top of descent, and when your datalink clearance
arrives (to read and answer **WILCO** right there), and keep a notification up with the time left and a
progress bar. Turn each one on or off under **Phone app → Notifications** in the app's
Settings. They come straight from FSTrack on your PC, so the phone has to be on the same Wi‑Fi, but the
app can be closed. Top of descent and time left need a SimBrief plan for the flight. To keep asking the
PC, Android shows a notification the whole time; it goes away by itself about 15 minutes after the sim
stops with the app closed, or when you tap **Stop** on it. **Show test notifications** (in the app's Settings, with or
without a PC, and on the "Can't reach" screen) shows one of each with a made-up flight.

**Without a PC:** tap **Use without a PC** on the first screen (or in the app's Settings). You get the
same map with weather, VATSIM, airport diagrams, SayIntentions' ATIS and frequencies (with your keys) and
your SimBrief plan, worked out on the phone. There's
no live flight or logbook, since those come from the sim on your PC. The first time, the app
downloads OurAirports' airport data (about 15 MB) for runways and diagrams.

**Updates:** the app checks for a new version when you open it (at most every 6 hours), or when you tap
**Check for app updates** in its Settings. It downloads FSTrack.apk from the Releases page and checks
it against the SHA-256 fingerprint GitHub publishes for it. Android only installs it if it's signed
with the same key as your copy. The first time, Android asks you to allow FSTrack to install apps.

**Security:** FSTrack only listens on your network while **Allow phones** is on, on port 8788 (the
main port + 1). Only paired phones get the map. Each pairing code works once, expires after
10 minutes, and is discarded after 5 wrong tries. Each phone gets its own key, which you can revoke.
The connection is plain HTTP, which is fine on your home Wi‑Fi but not on a network you don't trust.
To use the app away from home, use a private network such as [Tailscale](https://tailscale.com)
rather than opening ports on your router.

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

- `--host 0.0.0.0` lets any browser on your network open the map, at `http://<pc-ip>:8787`.
  There's no pairing or key on that address, so only use it on a network you trust. The Android app
  (above) is the safer way to use a phone.
- `--phone-port` sets the port for the Android app (default: `--port` + 1).
- The logbook (`logbook.db`, which is SQLite) and the airport data are stored in
  `%LOCALAPPDATA%\FSTrack` by default.

## How a flight is detected

| Phase    | Starts when                                                        |
|----------|--------------------------------------------------------------------|
| Taxi out | On the ground and moving faster than 5 kt (this is the block off)  |
| Airborne | Off the ground and faster than 40 kt or higher than 20 ft AGL      |
| Landed   | Back on the ground                                                 |
| Complete | Stopped with engines off for 5 s, or stopped for 3 min with engines on |

**Landing rate.** In MSFS it's the sim's own touchdown value (`PLANE TOUCHDOWN NORMAL VELOCITY`),
fixed at the instant of contact. X-Plane has no such value, so FSTrack streams the vertical speed and
the load on the gear 50 times a second and takes the sink rate in the frame the gear first carries
weight. If neither is available, it falls back to the worst sink rate over the 1.5 s before touchdown.
**Touchdown G** is the highest load factor in the 2 s after contact (bounces included). In X-Plane every
50 Hz frame counts; in MSFS it's read about 10 times a second, so a very short spike can be missed.
Up to 1.3 G shows green, up to 1.6 G amber, and above that red.

## Development

```bash
pip install -e ".[dev]"
pytest
```

To build the exe yourself on Windows, run `pip install pyinstaller` and then
`pyinstaller packaging/fstrack.spec`. The result is `dist\FSTrack.exe`. GitHub Actions builds and
smoke-tests it on every push to `main`. Pushing a `v*` tag attaches the exe to a GitHub Release.

The Android app is in `android/`, a Kotlin project with no libraries beyond Android itself. Build
it with Gradle 8.11 and the Android SDK: `gradle -p android assembleDebug`. GitHub Actions builds,
tests and lints it alongside the exe, and attaches a signed `FSTrack.apk` to each release. Signing
needs these repository secrets: `ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_PASSWORD`,
`ANDROID_KEY_ALIAS` and `ANDROID_KEY_PASSWORD`. Every release must use the same key, or phones
can't install the update.

The code is laid out like this:

- `fstrack/sources/` holds one connector per sim (`msfs.py`, `xplane.py`, `demo.py`), each producing
  normalised `Telemetry`.
- `fstrack/tracker.py` is the flight-phase state machine that writes to the logbook.
- `fstrack/logbook.py` is SQLite storage.
- `fstrack/server.py` is the FastAPI REST API, plus the `/ws/live` WebSocket feed.
- `fstrack/phone.py` handles pairing and the network listener for the Android app.
- `fstrack/static/` is the web UI, built with Leaflet and plain JS.
