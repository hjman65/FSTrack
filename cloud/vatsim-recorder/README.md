# FSTrack VATSIM recorder

VATSIM publishes only where each pilot is right now. This small Cloudflare Worker downloads
VATSIM's public data feed every minute, around the clock, and keeps every pilot's positions for
20 hours. When you click a VATSIM pilot, FSTrack asks it for that pilot's flight, so the line
goes back to their takeoff even if FSTrack wasn't open then. FSTrack joins this onto its own,
finer recording (every 15 s) from the moment it saw the pilot.

- `GET /track/<callsign>` returns `{"callsign", "points": [[lat, lon, unix time, on ground 0/1, heading, kt, altitude ft], ...]}`:
  the pilot's latest flight, oldest first, a point a minute. Answers are cached for a minute.
- Only VATSIM's public data passes through it; nothing about FSTrack's users.

It's built to run on Cloudflare's free plan; [src/store.js](src/store.js) explains how it stays
within the plan's daily limits. `npm test` checks that, including a simulated busy day.

## Deploying

```
npm install
npx wrangler login
npx wrangler deploy
```

FSTrack's address for it is `RECORDER_URL` in [fstrack/vatsim.py](../../fstrack/vatsim.py).
Watch it run with `npx wrangler tail`.
