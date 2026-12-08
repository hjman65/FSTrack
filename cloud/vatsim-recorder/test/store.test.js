// The recorder's storage logic, against Node's built-in SQLite standing in for Cloudflare's.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { Store, feedToBuckets, tidy, latestFlight, FLUSH_MIN, KEEP_HOURS, slotOf } from "../src/store.js";

// Cloudflare's ctx.storage.sql.exec(query, ...bindings), counting rows written as Cloudflare does.
function fakeSql() {
  const db = new DatabaseSync(":memory:");
  const sql = {
    written: 0,
    exec(q, ...args) {
      const stmt = db.prepare(q);
      if (/^\s*SELECT/i.test(q)) return { toArray: () => stmt.all(...args) };
      const r = stmt.run(...args);
      sql.written += Number(r.changes);
      return { toArray: () => [] };
    },
  };
  return sql;
}

// n pilots flying east at 450 kt from spread-out starts; minute m of the day.
function feed(n, minute, { parkedEvery = 0 } = {}) {
  const pilots = [];
  for (let i = 0; i < n; i++) {
    const parked = parkedEvery && i % parkedEvery === 0;
    const nm = parked ? 0 : (450 / 60) * minute;
    const lat = -60 + (i % 120), lon = -170 + ((i * 7) % 300) + nm / 60 / Math.cos((lat * Math.PI) / 180);
    pilots.push({ callsign: `TST${i}`, latitude: lat, longitude: ((lon + 540) % 360) - 180,
      groundspeed: parked ? 0 : 450, heading: parked ? 123 : 90, altitude: parked ? 433 : 35000,
      last_updated: new Date((minute * 60 - 5) * 1000).toISOString() });
  }
  return { pilots };
}

test("a pilot's whole flight comes back, saved spans and recent minutes joined, in order", () => {
  const sql = fakeSql(), store = new Store(sql);
  const start = 29000000; // Unix minutes
  for (let m = start; m < start + 300; m++) store.tick(m, feedToBuckets(feed(50, m - start), m * 60));
  const pts = store.track("TST7", start + 299);
  assert.equal(pts.length, 300); // one a minute, none lost between spans and recent rows
  assert.ok(pts.every((p, i) => !i || p[2] - pts[i - 1][2] === 60));
  assert.deepEqual(pts[0].slice(3), [0, 90, 450, 35000]); // [lat, lon, t, ground, heading, kt, ft]
  assert.deepEqual(store.track("NOBODY", start + 299), []);
});

test("parked aircraft keep only the ends of a stop; reused callsigns give only the latest flight", () => {
  const parked = [0, 1, 2, 3].map((i) => [47, -122, 100 + 60 * i, 1, 10, 0]);
  assert.deepEqual(tidy([...parked]).map((p) => p[2]), [100, 280]); // first and last of the stop
  const yesterday = [[10, 10, 0, 0, 0, 400], [10, 10.1, 60, 0, 0, 400]];
  const today = [[47, -122, 80000, 1, 0, 0], [47.01, -122, 80060, 1, 0, 10]];
  assert.deepEqual(latestFlight([...yesterday, ...today]), today);
});

test("rows saved before altitude was recorded still read, with altitude unknown", () => {
  const sql = fakeSql(), store = new Store(sql);
  const m = 29003000, slot = slotOf("OLD1");
  store.tick(m, Array.from({ length: 8 }, (_, b) => (b === slot % 8 ? `${slot}|OLD1|${m * 60}|47.00000|-122.00000|0|90|250` : "")));
  assert.deepEqual(store.track("OLD1", m), [[47, -122, m * 60, 0, 90, 250, null]]);
});

test("old flights are deleted once a day", () => {
  const sql = fakeSql(), store = new Store(sql);
  const day = 29001600 - 600; // so that +600 is a cleanup minute (minute % 1440 === 600)
  for (let m = day; m < day + FLUSH_MIN + 1; m++) store.tick(m, feedToBuckets(feed(20, m - day), m * 60));
  const later = day + 600 + 1440 * 2;
  assert.ok(store.cleanup(later) > 0);
  assert.deepEqual(store.track("TST3", later), []);
});

test("busy day (2,000 pilots): fits Cloudflare's free plan", () => {
  const sql = fakeSql(), store = new Store(sql);
  const start = 29002000, minutes = 1440;
  let worst = 0, total = 0;
  for (let m = start; m < start + minutes; m++) {
    const f = feed(2000, m - start, { parkedEvery: 3 });
    const t0 = performance.now();
    const buckets = feedToBuckets(f, m * 60); // done in the Worker...
    const t1 = performance.now();
    store.tick(m, buckets); // ...and this in the Durable Object: separate 10 ms allowances
    const t2 = performance.now();
    worst = Math.max(worst, t2 - t1);
    total += t2 - t1;
    if (m === start + 5) sql.written = 0; // the first minutes create tables
  }
  const writtenPerDay = sql.written + 2000 * (1440 / FLUSH_MIN); // + the deletes of a steady state
  console.log(`per minute in the Durable Object: average ${(total / minutes).toFixed(2)} ms, worst ${worst.toFixed(2)} ms;`
    + ` rows written per day ~${Math.round(writtenPerDay)} (free plan: 100,000)`);
  assert.ok(writtenPerDay < 100000);
  assert.ok(total / minutes < 5);
  const pts = store.track("TST1", start + minutes - 1);
  assert.ok(pts.length >= KEEP_HOURS * 60 - FLUSH_MIN, `${pts.length} points`);
});
