// Your aircraft on the map, its trail and the flight card.
"use strict";

// -------------------------------------------------------------- live data
let lastEventSeq = null;
function connect() {
  const ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}${location.pathname.replace(/[^/]*$/, "")}ws/live`);
  ws.onmessage = (m) => render(JSON.parse(m.data));
  ws.onclose = () => {
    setConn("off", "FSTrack offline", "Reconnecting…");
    setTimeout(connect, 2000);
  };
}

// The simulator block in the sidebar, and the chip at the top of the map.
function setConn(cls, text, sub = "") {
  $("conn").className = `pill ${cls}`;
  $("conn").querySelector("span").textContent = text;
  $("conn-sub").textContent = sub;
  $("mapchip").className = `mapchip ${cls}`;
  $("mapchip-sim").textContent = cls === "on" ? sub : text;
}

function render(s) {
  // After a self-update the server comes back as a new version: load its new UI.
  if (pageVersion === null) pageVersion = s.version;
  else if (s.version !== pageVersion) { location.reload(); return; }
  lastSnapshot = s;
  renderUpdate(s.update);

  if (s.connected) setConn("on", "Connected", s.sim);
  else setConn("wait", "Waiting for sim", `Looking for ${s.searching.join(", ")}`);

  const t = s.telemetry, f = s.flight;
  $("i-alt").textContent = t ? fmtInt(t.alt_ft) : "—";
  $("i-agl").textContent = t ? fmtInt(t.on_ground ? 0 : t.agl_ft) : "—";
  $("i-ias").textContent = t ? fmtInt(t.ias_kt) : "—";
  $("i-gs").textContent = t ? fmtInt(t.ground_speed_kt) : "—";
  $("i-vs").textContent = t ? (t.vs_fpm > 0 ? "+" : "") + fmtInt(t.vs_fpm) : "—";
  $("i-hdg").textContent = t ? String(Math.round(t.heading) % 360).padStart(3, "0") : "—";

  $("phase").textContent = PHASE_LABEL[f.phase] || f.phase;
  $("phase").className = `phase ${f.phase}`;
  const p = s.plan;
  const planned = p && (!f.flight_id || f.plan_id === p.ofp_id);
  const code = (id, ident) => { $(id).textContent = ident || "····"; $(id).classList.toggle("unknown", !ident); };
  code("r-dep", planned ? p.origin : f.flight_id ? f.dep_ident : null);
  code("r-arr", planned ? p.destination : null);
  $("callsign").textContent = planned && p.callsign ? p.callsign : "";
  $("aircraft").textContent = (planned && p.aircraft_icao) || t?.aircraft || "";
  renderProgress(planned ? s.progress : null);
  const arrives = renderSched(planned ? p : null, f, s.progress);
  renderTrackBar(f, planned ? s.progress : null, planned);
  if ((p?.ofp_id || null) !== loadedPlanId) loadPlan(p?.ofp_id || null);
  const start = f.block_off || f.takeoff;
  $("f-elapsed").textContent = start && t ? fmtDur(t.timestamp - start) : "—";
  $("f-dist").textContent = f.flight_id ? `${f.distance_nm} nm` : "—";
  // In the air: how long is left. Otherwise the landing.
  const left = f.phase === "airborne" ? arrives ?? (planned ? s.progress?.dest_eta : null) : null;
  $("f-land-label").textContent = left ? "Time left" : "Landing";
  $("f-land").innerHTML = left ? esc(fmtMins(Math.max(0, left - Date.now() / 1000) / 60)) : f.landing_vs_fpm != null
    ? `<span class="${lrClass(f.landing_vs_fpm)}">${lrText(f.landing_vs_fpm)}</span>${f.landing_g != null
      ? `<small class="${gClass(f.landing_g)}">${gText(f.landing_g)}</small>` : ""}` : "—";

  const phase = PHASE_LABEL[f.phase] || f.phase, call = $("callsign").textContent, ends = [$("r-dep"), $("r-arr")].map((e) => e.textContent);
  const mini = `<b>${esc(call || phase)}</b>${[ends[1] !== "····" ? ends.map(esc).join(" → ") : ends[0] !== "····" && `from ${esc(ends[0])}`,
    left ? `${esc($("f-land").textContent)} left` : call && esc(phase)].filter(Boolean).join(" · ")}`;
  if ($("fc-mini")._html !== mini) { $("fc-mini").innerHTML = mini; $("fc-mini")._html = mini; }

  // The sim went away or is in its menus (no position): whatever comes next may be a new flight.
  if (!s.connected || !t || (Math.abs(t.lat) < 0.01 && Math.abs(t.lon) < 0.01)) trailGap = true;
  else updatePlane(t, f);
  if (f.landing && f.landing_vs_fpm != null) lastLanding = { t: f.landing, vs: f.landing_vs_fpm, g: f.landing_g };
  drawLanding();
  if (!t && planeMarker) {
    map.removeLayer(planeMarker); planeMarker = null;
    cancelAnimationFrame(own.raf); own.raf = 0; own.shown = null; own.queue = [];
  }
  renderTraffic(s.traffic);
  $("live-dot").classList.toggle("hidden", f.phase === "idle");
  renderPages();

  for (const e of s.events) {
    if (lastEventSeq !== null && e.seq > lastEventSeq) onEvent(e.event);
  }
  lastEventSeq = s.events.length ? s.events[s.events.length - 1].seq : (lastEventSeq ?? 0);
}

// The map repeats east-west, and panning past the date line jumps to the next copy of the world,
// so draw your aircraft and its line on whichever copy is nearest the middle of the view.
const shiftNear = (lon, ref) => 360 * Math.round((ref - lon) / 360);
const shiftPts = (pts, s) => (s ? pts.map((p) => [p[0], p[1] + s, ...p.slice(2)]) : pts);
function placeOwn(lat, lon) {
  const s = shiftNear(lon, map.getCenter().lng);
  if (s !== ownShift) { ownShift = s; drawTrail(); }
  const ll = [lat, lon + s];
  if (!planeMarker) planeMarker = L.marker(ll, { icon: planeIcon, interactive: false, pane: "ownship" }).addTo(map);
  else planeMarker.setLatLng(ll);
  trail.head(ll);
  return ll;
}

// Your aircraft moves smoothly instead of jumping 4 times a second: it's played back a moment
// behind (OWN_DELAY_S) along the positions the sim gave, at the times the sim gave them, so its
// speed on screen is steady even though updates arrive unevenly. The heading turns the short way
// round. Positions join the line once the aircraft has been drawn past them, and the line's last
// stretch is moved with the aircraft every frame, so the line stays attached to it. In follow mode
// the map moves with it frame by frame, so the aircraft stays still on screen.
const OWN_DELAY_S = 0.35;
const own = { queue: [], shown: null, offset: null, raf: 0 };  // queue: [{ t, lat, lon, hdg, pt }], oldest first
const turnTo = (a, b) => ((b - a + 540) % 360) - 180;  // shortest turn from heading a to b, degrees
function drawOwn(pos) {
  own.shown = pos;
  const ll = placeOwn(pos.lat, pos.lon);
  const svg = planeMarker.getElement()?.querySelector("svg");
  if (svg) svg.style.transform = `rotate(${pos.hdg}deg)`;
  if (view === "map" && follow && !mapZooming && !firstFix) {
    const off = map.latLngToContainerPoint(ll).subtract(map.getSize().divideBy(2));
    if (Math.abs(off.x) >= 1 || Math.abs(off.y) >= 1) map.panBy(off, { animate: false });
  }
}
function commitOwn(pt) {
  const last = trailPts[trailPts.length - 1];
  if (pt === last || (last && !keepPoint(last, pt))) return;
  trailPts.push(pt);
  if (rescaleTrail()) drawTrail(false);
  else trail.add(shiftPts([pt], ownShift)[0]);
}
// The cruise altitude of the loaded plan, if it starts where your line does (within 10 nm).
function planTop() {
  const o = currentPlan?.origin, start = trailPts[0];
  if (!o || o.lat == null || !start || distNm({ lat: start[0], lon: start[1] }, o) > 10) return 0;
  return Math.max(currentPlan.initial_alt_ft || 0, ...(currentPlan.fixes || []).map((f) => f.alt_ft || 0));
}
// Fit the line's colours to its lowest and highest points; true if they changed.
function rescaleTrail() {
  trailScale.reset();  // the line can lose points (a new flight), so look at all of them
  trailScale.cruise = planTop();
  return trailScale.take(trailPts);
}
function drawTrail(rescale = true) {
  if (rescale) rescaleTrail();
  trail.set(shiftPts(trailPts, ownShift));
  drawLanding();
}

// The landing rate, at the spot where the aircraft touched down. The flight gives the time of the
// touchdown; the line ([lat, lon, ft, on ground, t] points) has where that was.
function touchdownAt(pts, t) {
  let i = pts.length - 1;
  if (i < 0 || pts[i][4] < t || pts[0][4] > t) return null;  // not drawn that far yet, or another flight's
  while (i > 0 && pts[i - 1][4] >= t) i--;
  const b = pts[i], a = pts[i - 1] || b, dt = b[4] - a[4];
  if (dt > 30) return null;  // a gap in the line: the spot isn't known
  const k = dt > 0 ? (t - a[4]) / dt : 1;
  return [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k];
}
map.createPane("landing").style.zIndex = 685;  // over traffic, under your aircraft
map.getPane("landing").style.pointerEvents = "none";
// A yellow dot with a landing plane; pointing at it (or tapping it) shows the landing rate beside it.
const landingMark = (vs, g) => `<i class="td-dot"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2 22h20"/><path fill="currentColor"
  d="M3.77 10.77 2 9l2-4.5 1.1.55c.55.28.9.84.9 1.45s.35 1.17.9 1.45L8 8.5l3-6 1.05.53a2 2 0 0 1 1.09 1.52l.72 5.4a2 2 0 0 0 1.09 1.52l4.4 2.2c.42.22.78.55 1.01.96l.6 1.03c.49.88-.06 1.98-1.06 2.1l-1.18.15c-.47.06-.95-.02-1.37-.24L4.29 11.15a2 2 0 0 1-.52-.38Z"/></svg></i>
  <span class="td-tag">${fpmText(vs)}${g != null ? ` · ${gText(g)}` : ""}</span>`;
const landingIcon = (vs, g) => L.divIcon({ className: "td-mark", iconSize: [0, 0], html: landingMark(vs, g) });
// The live flight's last landing: { t, vs, g }. Stays after the flight is saved, for as long as its line does.
let lastLanding = null;
let landingMarker = null;
function drawLanding() {
  const at = lastLanding && touchdownAt(trailPts, lastLanding.t);
  if (!at) { if (landingMarker) { map.removeLayer(landingMarker); landingMarker = null; } return; }
  const ll = [at[0], at[1] + ownShift], key = `${lastLanding.vs} ${lastLanding.g}`;
  if (!landingMarker) landingMarker = L.marker(ll, { icon: landingIcon(lastLanding.vs, lastLanding.g), interactive: false, pane: "landing" }).addTo(map);
  else {
    landingMarker.setLatLng(ll);
    if (landingMarker._key !== key) landingMarker.setIcon(landingIcon(lastLanding.vs, lastLanding.g));
  }
  landingMarker._key = key;
}
function keepPoint(last, p) {
  const d = L.latLng(last[0], last[1]).distanceTo([p[0], p[1]]);
  const turned = last[5] != null && p[5] != null && Math.abs(turnTo(last[5], p[5])) >= 3;
  return d > 30 || (turned && d > 4);
}
function ownFrame() {
  own.raf = 0;
  if (mapZooming) { own.raf = requestAnimationFrame(ownFrame); return; }  // see mapZooming in map.js
  const q = own.queue;
  if (!planeMarker || !q.length) return;
  const at = Date.now() / 1000 + own.offset - OWN_DELAY_S;
  while (q.length > 1 && q[1].t <= at) commitOwn(q.shift().pt);  // passed: on the line now
  const a = q[0], b = q[1];
  if (!b) {  // nothing newer yet: wait at the newest position
    if (at >= a.t) commitOwn(a.pt);
    drawOwn(a);
    if (at < a.t) own.raf = requestAnimationFrame(ownFrame);
    return;
  }
  const f = Math.max(0, Math.min(1, (at - a.t) / Math.max(b.t - a.t, 1e-3)));
  drawOwn({ lat: a.lat + (b.lat - a.lat) * f, lon: a.lon + (b.lon - a.lon) * f, hdg: a.hdg + turnTo(a.hdg, b.hdg) * f });
  own.raf = requestAnimationFrame(ownFrame);
}
function moveOwn(sample, snap) {
  // The sim's clock against this device's: the smallest delay seen, slowly let go of in case a
  // clock changes, so a late update doesn't hold the aircraft back.
  const o = sample.t - Date.now() / 1000;
  own.offset = own.offset == null || snap ? o : Math.max(o, own.offset - 0.002);
  if (snap || !own.queue.length || sample.t <= own.queue[own.queue.length - 1].t) {
    own.queue = [sample];
    cancelAnimationFrame(own.raf);
    own.raf = 0;
    if (!mapZooming) {
      commitOwn(sample.pt);
      drawOwn(sample);
      return;
    }  // else drawn by the first frame after the zoom: see mapZooming in map.js
  } else own.queue.push(sample);
  if (own.queue.length > 40 && !mapZooming) commitOwn(own.queue.shift().pt);  // far behind (a hidden tab): catch up
  if (!own.raf) own.raf = requestAnimationFrame(ownFrame);
}
// Keep the view on the world's main copy (-180 to 180). Dragging wraps by itself, but zooming in
// on a copy to the side, or a fast flick, can leave it on another copy, where traffic, ATC,
// weather, runways and diagrams (all at their real longitudes) would be missing. The copies look
// the same, so moving back by whole worlds doesn't show.
map.on("moveend", () => {
  const lng = map.getCenter().lng;
  if (Math.abs(lng) > 180) {
    const worlds = Math.round(lng / 360);
    const px = map.project([0, 360 * worlds]).x - map.project([0, 0]).x;
    carryTiles(map, -worlds);
    map.panBy([-px, 0], { animate: false });  // fires moveend again, from the main copy
    return;
  }
  if (planeMarker && own.shown) placeOwn(own.shown.lat, own.shown.lon);
});

function updatePlane(t, f) {
  // Keep the line's longitudes continuous: past 180° east carries on at 181°, not -179°.
  const prevPt = trailPts[trailPts.length - 1];
  const newest = own.queue[own.queue.length - 1];
  const ref = newest ? newest.lon : prevPt ? prevPt[1] : t.lon;
  const lon = t.lon + shiftNear(t.lon, ref);

  // Your aircraft always has its line behind it, from the gate, for the whole flight. While the
  // logbook has a flight going, the line is that flight's logged track plus what's arrived since,
  // and nothing on this page cuts it: a sim that froze, stuttered or dropped out for a moment
  // (the flight carries on when it's back) only fills the line in again from the log. A new flight
  // starts it afresh. With no flight going (before block off, after block on) the line is only kept
  // here, and starts again if the aircraft is moved further than it could have flown (a new flight
  // somewhere else, or a slew), or comes back from the sim's menus somewhere else.
  const fix = { lat: t.lat, lon: t.lon, t: t.timestamp, gs: t.ground_speed_kt || 0 };
  const pt = [t.lat, lon, t.alt_ft, !!t.on_ground, t.timestamp, t.heading];
  let resync = false, snap = !trailFix || trailGap;
  if (trailFix) {
    const jumped = L.latLng(trailFix.lat, trailFix.lon).distanceTo([t.lat, t.lon]);
    const dt = Math.max(1, fix.t - trailFix.t);
    const couldFly = (Math.max(trailFix.gs, fix.gs, 100) * dt / 3600 * 3 + 1) * 1852;
    // Moved further than it could have flown (a new flight loaded somewhere else, or a slew), or
    // back from the sim's menus somewhere else with no flight going: a new line.
    if (jumped > couldFly || (!f.flight_id && trailGap && jumped > 1000)) {
      snap = true;
      trailPts = [pt];
      trailLanded = false;
      drawTrail();
    } else if (f.flight_id && f.flight_id === trailFlightId && trailGap) resync = true;
  }
  trailFix = fix;
  trailGap = false;
  if (f.flight_id !== trailFlightId) {
    trailFlightId = f.flight_id;
    if (f.flight_id) {
      // A new departure after a landing starts a new line (its log brings back the gate and
      // pushback). Otherwise the line carries on: the logbook can start its flight again in the
      // same place (FSTrack restarted, say), and that's still the same flight to you.
      if (trailLanded) {
        const since = Math.min(f.block_off || Infinity, f.takeoff || Infinity, t.timestamp) - 1;
        trailPts = trailPts.filter((p) => p[4] >= since);
        trailLanded = false;
        drawTrail();
      }
      resync = true;
    }
  }
  if (f.phase === "landed") trailLanded = true;
  if (resync) loadTrail(f.flight_id);
  // Joins the line once the aircraft has been drawn there (every 30 m, more often in turns).
  moveOwn({ t: t.timestamp, lat: t.lat, lon, hdg: t.heading || 0, pt }, snap);
  if (view === "map" && firstFix) {
    map.setView(placeOwn(t.lat, lon), 11);
    firstFix = false;
  }
}

// The logged track of the flight going (the server keeps it, whatever happens to this page), with
// the positions this page has had since the last one logged after it.
function loadTrail(id) {
  const n = ++trailLoads;
  fetch(`api/flights/${id}`).then((r) => (r.ok ? r.json() : null)).then((d) => {
    if (!d || n !== trailLoads || trailFlightId !== d.id || !d.track.length) return;
    // track rows: [t, lat, lon, alt_ft, gs_kt, vs_fpm, hdg, on_ground]
    const lastT = d.track[d.track.length - 1][0];
    const logged = ownCurve(d.track);
    // The log fills in its own stretch; what the page has from before and after it stays.
    const firstT = d.track[0][0];
    const before = trailPts.filter((p) => p[4] < firstT - 0.5), after = trailPts.filter((p) => p[4] > lastT);
    trailPts = before.concat(logged, after);
    // The log has real longitudes, but the aircraft's are kept continuous since the page was opened
    // (Haneda is -220° after flying there from Honolulu): put the line on the aircraft's copy of
    // the world, or the two would be joined by a line right across the map.
    const newest = own.queue[own.queue.length - 1];
    if (newest) trailPts.push([newest.lat, newest.lon]);
    unwrapBack(trailPts);
    if (newest) trailPts.pop();
    drawTrail();
  }).catch(() => { if (n === trailLoads) setTimeout(() => trailFlightId === id && loadTrail(id), 5000); });
}

// Your logged track ([t, lat, lon, alt_ft, gs_kt, vs_fpm, hdg, on_ground] rows, a few seconds or a
// few degrees of turn apart) as a smooth line: between two points it follows the curve that leaves
// the first and reaches the second along each one's heading (as VATSIM pilots' trails do), with
// points every ~40 m and every degree of turn in turns. Straight stretches need no extra points.
// [lat, lon, ft, on ground, t, heading], like the points the page adds itself.
function ownCurve(track) {
  const pts = track.map((r) => ({ t: r[0], lat: r[1], lon: r[2], alt_ft: r[3], ground_speed_kt: r[4], heading: r[6], ground: !!r[7] }));
  const out = [];
  for (let i = 0; i < pts.length; i++) {
    const A = pts[i], B = pts[i + 1];
    out.push([A.lat, A.lon, A.alt_ft, A.ground, A.t, A.heading]);
    if (!B || Math.abs(turnTo(A.heading, B.heading)) < 2 || B.t - A.t > 120) continue;
    const arc = Math.max(distNm(A, B), ((A.ground_speed_kt + B.ground_speed_kt) / 2) * (B.t - A.t) / 3600);
    const n = Math.min(24, Math.max(Math.ceil(arc / 0.02), Math.ceil(Math.abs(turnTo(A.heading, B.heading)))));  // ~40 m and 1° apart
    for (let j = 1; j < n; j++) {
      const p = pathBetween(A, B, j / n);
      out.push([p.lat, p.lon, p.alt_ft, p.ground, A.t + (B.t - A.t) * j / n, p.heading]);
    }
  }
  return out;
}

let toastTimer = null;
// What an event from the tracker means, in words ("" for ones not worth showing).
function eventText(ev) {
  const kind = ev.split(":")[0];
  return {
    block_off: "Block off: flight started",
    started_airborne: "Flight started (in the air)",
    takeoff: "Takeoff",
    // "touchdown" fires at contact; "landing" ~2 s later with the sim's own figures and the G.
    landing: `Landing: ${ev.split(":")[1]} fpm${ev.split(":")[2] ? ` · ${Number(ev.split(":")[2]).toFixed(2)} G` : ""}`,
    bounce: "Bounce!",
    block_on: "Block on: flight saved to logbook",
    incomplete: "Flight saved as incomplete",
    discarded: "Flight discarded (never took off)",
  }[kind] || "";
}
function onEvent(ev) {
  const kind = ev.split(":")[0];
  const msg = eventText(ev);
  if (!msg) return;
  const el = $("toast");
  el.textContent = msg;
  el.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add("hidden"), 5000);
  if (kind === "block_on" && (view === "logbook" || view === "dashboard")) loadLogbook();
}
