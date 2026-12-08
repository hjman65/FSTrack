// FSTrack's VATSIM recorder, a Cloudflare Worker (see store.js for how positions are kept).
//
// Every minute (cron): download VATSIM's public data feed and record every pilot's position.
// GET /track/<callsign>: that pilot's latest flight so far, for FSTrack to draw:
//   {"callsign", "points": [[lat, lon, unix time, on ground 0/1, heading, kt, altitude ft], ...]}
//
// Only VATSIM's public data passes through here: nothing about FSTrack's users. Answers are
// cached for a minute, so repeated requests for a pilot cost almost nothing.

import { DurableObject } from "cloudflare:workers";
import { Store, feedToBuckets } from "./store.js";

const FEED_URL = "https://data.vatsim.net/v3/vatsim-data.json";
const CALLSIGN = /^[A-Z0-9_-]{2,16}$/i;
const CACHE_S = 60;

// One instance holds all the data (Cloudflare's SQLite-backed Durable Object).
export class Recorder extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.store = new Store(ctx.storage.sql);
  }
  // The minute's work is done here, not in the Worker's cron handler: a Worker on the free plan
  // gets 10 ms of computing per run, a Durable Object call far more, and reading the feed
  // alone can take ~10 ms on Cloudflare's servers.
  async record(nowMs) {
    const r = await fetch(FEED_URL, { headers: { "User-Agent": "FSTrack-recorder", Accept: "application/json" } });
    if (!r.ok) throw new Error(`VATSIM feed: HTTP ${r.status}`);
    const feed = await r.json();
    const result = this.store.tick(Math.floor(nowMs / 60000), feedToBuckets(feed, Math.round(nowMs / 1000)));
    return { pilots: feed.pilots?.length ?? 0, ...result };
  }
  track(callsign, minute) { return this.store.track(callsign, minute); }
}

const recorder = (env) => env.RECORDER.get(env.RECORDER.idFromName("vatsim"));
const json = (body, status = 200, extra = {}) => new Response(JSON.stringify(body), {
  status,
  headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*", ...extra },
});

export default {
  async scheduled(controller, env, ctx) {
    const r = await recorder(env).record(controller.scheduledTime || Date.now());
    console.log(`recorded ${r.pilots} pilots; saved ${r.saved}; deleted ${r.deleted}`);
  },

  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (request.method !== "GET") return json({ error: "method not allowed" }, 405);
    if (url.pathname === "/") return json({ service: "FSTrack VATSIM recorder", track: "/track/<callsign>" });
    const m = url.pathname.match(/^\/track\/([^/]+)$/);
    if (!m) return json({ error: "not found" }, 404);
    const callsign = decodeURIComponent(m[1]).toUpperCase();
    if (!CALLSIGN.test(callsign)) return json({ error: "bad callsign" }, 400);

    const cache = caches.default;
    const key = new Request(`${url.origin}/track/${callsign}`);
    const hit = await cache.match(key);
    if (hit) return hit;
    const points = await recorder(env).track(callsign, Math.floor(Date.now() / 60000));
    const res = json({ callsign, points }, 200, { "Cache-Control": `public, max-age=${CACHE_S}` });
    ctx.waitUntil(cache.put(key, res.clone()));
    return res;
  },
};
