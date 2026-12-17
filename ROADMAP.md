# Roadmap

What's next for FSTrack, most important first. Keep it short: delete items once they're released, since
the commit history has the rest. Current version: see `fstrack/__init__.py`.

## Next

1. **A smoother map, the dark one above all.** It sometimes feels sluggish. First suspect: the dark map is the
   normal one with its colours inverted by the browser, which has to be redone as it moves. Measure first.

## Small fixes

- README: the Live map bullet still describes the instrument strip. It became a tab on the flight card
  in v0.12.1.
- GitHub releases before v0.18.0 have no notes, and new ones are filled in by hand from the release commit's
  bullet list. Let the release build do it.
- CI doesn't run the VATSIM recorder's tests (`npm test` in `cloud/vatsim-recorder`).
- Some older tests still try to reach the internet (they pass without it). Give them fake data instead.
- The page's JavaScript is only checked for syntax. Add tests for the parts that have broken before:
  date line drawing and flight path curves.

## Ideas, not decided

Suggestions to pick from. Move one to Next when it's wanted, and delete the ones that aren't.

- Export the whole logbook as CSV (today it's one flight at a time, as GeoJSON).
- A map of every route flown, on the dashboard or logbook page.
- Landing rate trends over time, per aircraft.
- Waypoints outside the US without X-Plane: copy X-Plane's to the phone when it connects (check the data's
  licence first), or read MSFS's own through SimConnect.
- The phone reading X-Plane directly over Wi-Fi, so your aircraft shows without FSTrack on the PC.

## Decided against

- **Accounts and online sharing.** FSTrack stays on your own PC and phone.
- **Dashboard, live flight, logbook and hangar on the phone without a PC.** They're about your own flights,
  which come from the sim. Connected to a PC, the phone shows them all. On its own it's a map: VATSIM,
  weather, airports (with SayIntentions' ATIS and frequencies) and your SimBrief plan.
- **Predicting where VATSIM pilots are now.** It was closer to real time but wrong in turns, so they're
  drawn about 40 seconds behind, on the path they really flew.
