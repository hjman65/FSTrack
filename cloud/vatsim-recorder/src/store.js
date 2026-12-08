// FSTrack's VATSIM recorder: storage and the work each minute.
//
// VATSIM publishes only where pilots are right now. This keeps where each one has been, so
// FSTrack can draw a pilot's whole flight, even from before FSTrack was opened. It runs on
// Cloudflare's free plan, whose daily limits shape the design:
//
// - 10 ms of computing per run, so each minute does only a small, fixed amount of work.
// - 100,000 rows written per day, so positions aren't saved one row each (that would be
//   ~1.3 million a day). Instead:
//   * Every minute, all positions go into BUCKETS "recent" rows (pilots split by callsign),
//     kept for a little over FLUSH_MIN minutes, overwriting the oldest: 8 writes a minute.
//   * Every FLUSH_MIN minutes, each pilot's positions from that stretch are saved as one
//     "span" row. Pilots are spread over the minutes (by a hash of their callsign), so each
//     minute only saves the 1/FLUSH_MIN of pilots whose turn it is, and only reads the one
//     bucket they're all in.
//   * Once a day, spans older than KEEP_HOURS are deleted.
//   That's ~11,500 + about 12 per pilot a day, plus the same again in deletes: ~40,000-60,000.

export const BUCKETS = 8;
export const FLUSH_MIN = 120;
export const KEEP_RECENT = FLUSH_MIN + 15; // minutes of recent rows kept
export const KEEP_HOURS = 20; // longer than the longest flights
export const SPAN_SLOTS = Math.ceil((KEEP_HOURS * 60) / FLUSH_MIN) + 2; // span rows per pilot, reused in turn
export const ON_GROUND_KT = 40; // as FSTrack: VATSIM doesn't say whether a pilot is on the ground
export const NEW_FLIGHT_GAP_S = 20 * 60; // a callsign gone this long, or that jumped
export const NEW_FLIGHT_JUMP_NM = 50; // this far, is a different flight (callsigns get reused)

// FNV-1a: a stable, quick hash, so a callsign always gets the same turn and bucket.
export function hash(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}
export const slotOf = (callsign) => hash(callsign) % FLUSH_MIN; // its minute (mod FLUSH_MIN) to be saved
export const bucketOf = (callsign) => slotOf(callsign) % BUCKETS;

const epoch = (iso) => {
  const t = Date.parse(`${String(iso || "").slice(0, 19)}Z`);
  return Number.isFinite(t) ? Math.round(t / 1000) : null;
};

// One pilot as a line of a recent row: "slot|callsign|t|lat|lon|ground|heading|kt|ft". The slot
// first lets the saving step find its pilots without hashing every line. (Lines saved before
// altitude was added end at kt.)
export function pilotLine(p, nowS) {
  const lat = Number(p.latitude), lon = Number(p.longitude);
  if (!p.callsign || !Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  const gs = Math.round(p.groundspeed || 0);
  const t = epoch(p.last_updated) ?? nowS;
  return [slotOf(p.callsign), p.callsign, t, lat.toFixed(5), lon.toFixed(5), gs < ON_GROUND_KT ? 1 : 0,
    Math.round(((p.heading || 0) % 360 + 360) % 360), gs, Math.round(p.altitude || 0)].join("|");
}

// The feed as BUCKETS strings of lines.
export function feedToBuckets(feed, nowS) {
  const out = Array.from({ length: BUCKETS }, () => []);
  for (const p of feed.pilots || []) {
    const line = pilotLine(p, nowS);
    if (line) out[Number(line.slice(0, line.indexOf("|"))) % BUCKETS].push(line);
  }
  return out.map((lines) => lines.join("\n"));
}

// "t|lat|lon|ground|heading|kt|ft" -> [lat, lon, t, ground, heading, kt, ft], FSTrack's trail
// format. ft is null for points saved before altitude was recorded.
const toPoint = (f) => [Number(f[1]), Number(f[2]), Number(f[0]), Number(f[3]), Number(f[4]), Number(f[5]),
  f[6] === undefined || f[6] === "" ? null : Number(f[6])];

function distNm(a, b) {
  const k = Math.cos((a[0] * Math.PI) / 180);
  const dLon = ((b[1] - a[1] + 540) % 360) - 180;
  return Math.hypot(dLon * 60 * k, (b[0] - a[0]) * 60);
}

// Points in time order without repeats; a parked aircraft keeps only its first and last point.
export function tidy(points) {
  points.sort((a, b) => a[2] - b[2]);
  const out = [];
  for (const p of points) {
    const last = out[out.length - 1];
    if (last && p[2] === last[2]) continue;
    const prev = out[out.length - 2];
    if (last && prev && p[0] === last[0] && p[1] === last[1] && last[0] === prev[0] && last[1] === prev[1]) {
      out[out.length - 1] = p; // still parked: move the run's end along instead of adding a point
      continue;
    }
    out.push(p);
  }
  return out;
}

// Only the latest flight: callsigns are reused (the same airline flight every day).
export function latestFlight(points) {
  let start = 0;
  for (let i = 1; i < points.length; i++) {
    if (points[i][2] - points[i - 1][2] > NEW_FLIGHT_GAP_S || distNm(points[i - 1], points[i]) > NEW_FLIGHT_JUMP_NM) start = i;
  }
  return points.slice(start);
}

export class Store {
  // sql: Cloudflare's ctx.storage.sql (or a stand-in with the same exec()).
  constructor(sql) {
    this.sql = sql;
    sql.exec(`CREATE TABLE IF NOT EXISTS recent (
      bucket INTEGER NOT NULL, ring INTEGER NOT NULL, minute INTEGER NOT NULL, data TEXT NOT NULL,
      PRIMARY KEY (bucket, ring))`);
    sql.exec(`CREATE TABLE IF NOT EXISTS spans (
      callsign TEXT NOT NULL, ring INTEGER NOT NULL, end_minute INTEGER NOT NULL, pts TEXT NOT NULL,
      PRIMARY KEY (callsign, ring))`);
  }

  // The work for one minute: `buckets` from feedToBuckets(), `minute` = Unix minutes.
  tick(minute, buckets) {
    const ring = minute % KEEP_RECENT;
    buckets.forEach((data, bucket) => {
      this.sql.exec(`INSERT OR REPLACE INTO recent (bucket, ring, minute, data) VALUES (?, ?, ?, ?)`, bucket, ring, minute, data);
    });
    const saved = this.saveSpans(minute);
    let deleted = 0;
    if (minute % 1440 === 600) deleted = this.cleanup(minute); // once a day, at 10:00 UTC
    return { saved, deleted };
  }

  // Save, as one span row each, the last FLUSH_MIN minutes of the pilots whose turn it is.
  saveSpans(minute) {
    const slot = minute % FLUSH_MIN, prefix = `${slot}|`;
    const byPilot = new Map();
    const rows = this.sql.exec(`SELECT data FROM recent WHERE bucket = ? AND minute > ? AND minute <= ?`,
      slot % BUCKETS, minute - FLUSH_MIN, minute).toArray();
    for (const { data } of rows) {
      for (const line of data.split("\n")) {
        if (!line.startsWith(prefix)) continue;
        const f = line.split("|");
        const cs = f[1];
        if (!byPilot.has(cs)) byPilot.set(cs, []);
        byPilot.get(cs).push(toPoint(f.slice(2)));
      }
    }
    const spanRing = Math.floor(minute / FLUSH_MIN) % SPAN_SLOTS;
    for (const [cs, points] of byPilot) {
      const pts = tidy(points).map((p) => [p[2], p[0], p[1], p[3], p[4], p[5], p[6] ?? ""].join("|")).join(";");
      this.sql.exec(`INSERT OR REPLACE INTO spans (callsign, ring, end_minute, pts) VALUES (?, ?, ?, ?)`, cs, spanRing, minute, pts);
    }
    return byPilot.size;
  }

  cleanup(minute) {
    const old = minute - KEEP_HOURS * 60 - FLUSH_MIN;
    const n = this.sql.exec(`SELECT COUNT(*) AS n FROM spans WHERE end_minute < ?`, old).toArray()[0].n;
    if (n) this.sql.exec(`DELETE FROM spans WHERE end_minute < ?`, old);
    return n;
  }

  // A pilot's latest flight, oldest point first, as [lat, lon, t, ground, heading, kt, ft].
  track(callsign, minute) {
    const points = [];
    const spans = this.sql.exec(`SELECT pts FROM spans WHERE callsign = ? AND end_minute >= ?`,
      callsign, minute - KEEP_HOURS * 60).toArray();
    for (const { pts } of spans) {
      for (const p of pts.split(";")) if (p) points.push(toPoint(p.split("|")));
    }
    const prefix = `${slotOf(callsign)}|${callsign}|`;
    const recent = this.sql.exec(`SELECT data FROM recent WHERE bucket = ? AND minute > ?`,
      bucketOf(callsign), minute - FLUSH_MIN - 10).toArray();
    for (const { data } of recent) {
      let i = data.startsWith(prefix) ? 0 : data.indexOf(`\n${prefix}`);
      if (i < 0) continue;
      if (i > 0) i += 1;
      const end = data.indexOf("\n", i);
      points.push(toPoint(data.slice(i + prefix.length, end < 0 ? undefined : end).split("|")));
    }
    return latestFlight(tidy(points));
  }
}
