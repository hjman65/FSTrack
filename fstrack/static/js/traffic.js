// Other aircraft: the sim's traffic, VATSIM pilots, the aircraft card and its route.
"use strict";

// ----------------------------------------------------------------- traffic
// Two independent layers: aircraft in the sim (AI, multiplayer, SayIntentions / Skynet), sent
// with each live snapshot, and VATSIM pilots, fetched from VATSIM's feed while the layer is on.
function trafficAlt(a) { return a.on_ground ? "GND" : altText(a.alt_ft); }
function altText(ft) {
  return ft >= 18000 ? `FL${String(Math.round(ft / 100)).padStart(3, "0")}` : `${fmtInt(Math.round(ft / 100) * 100)} ft`;
}
function speedLine(a, extra = []) {
  return [
    trafficAlt(a),
    a.ground_speed_kt != null && !a.on_ground ? `${fmtInt(a.ground_speed_kt)} kt` : "",
    a.vs_fpm != null && Math.abs(a.vs_fpm) >= 100 ? `${a.vs_fpm > 0 ? "+" : ""}${fmtInt(a.vs_fpm)} fpm` : "",
    ...extra,
  ].filter(Boolean).join(" · ");
}
// The card of the aircraft you clicked, under your flight card. `sel` is the selection, which
// knows its departure and arrival airports' positions once its route has been drawn.
function putText(id, text) { const el = $(id); if (el.textContent !== text) el.textContent = text; }
function fillTrafficCard(a, sel) {
  const vatsim = sel.kind === "vatsim";
  putText("tc-src", vatsim ? "VATSIM" : "Sim traffic");
  $("tc-src").className = `phase ${vatsim ? "vatsim" : "simtraffic"}`;
  putText("tc-callsign", (vatsim ? a.callsign : a.callsign || a.atc_id) || "Unknown");
  putText("tc-type", a.type || "");
  putText("tc-sub", (vatsim
    ? [a.name, a.rules, a.squawk ? `Squawk ${a.squawk}` : ""]
    : [a.title, a.atc_id && a.atc_id !== a.callsign ? a.atc_id : ""]).filter(Boolean).join(" · "));
  const code = (id, ident) => { putText(id, ident || "····"); $(id).classList.toggle("unknown", !ident); };
  code("tc-dep", a.departure);
  code("tc-arr", a.arrival);
  const mini = `<b>${esc($("tc-callsign").textContent)}</b>${a.departure || a.arrival ? `${esc(a.departure || "····")} → ${esc(a.arrival || "····")}` : esc(a.type || "")}`;
  if ($("tc-mini")._html !== mini) { $("tc-mini").innerHTML = mini; $("tc-mini")._html = mini; }
  // Distances along the great circle from its departure and to its arrival airport.
  const flown = sel.dep ? distNm(sel.dep, a) : null, toGo = sel.arr ? distNm(a, sel.arr) : null;
  const gs = a.on_ground ? 0 : a.ground_speed_kt || 0;
  putText("tc-dep-n", flown != null ? `${fmtInt(flown)} nm flown` : !a.departure && !a.arrival && vatsim ? "No flight plan" : "");
  putText("tc-arr-n", toGo != null ? `${fmtInt(toGo)} nm to go${gs >= 50 && toGo >= 1 ? ` · ${fmtMins((toGo / gs) * 60)}` : ""}` : "");
  const frac = flown != null && toGo != null ? flown / Math.max(1e-6, flown + toGo) : null;
  $("tc-track").classList.toggle("hidden", frac == null);
  if (frac != null) {
    const pct = `${(frac * 100).toFixed(1)}%`;
    $("tc-fill").style.width = pct;
    $("tc-plane").style.left = pct;
  }
  putText("tc-alt", trafficAlt(a));
  putText("tc-gs", a.ground_speed_kt != null ? `${fmtInt(a.ground_speed_kt)} kt` : "—");
  putText("tc-vs", a.vs_fpm != null && !a.on_ground ? `${a.vs_fpm > 0 ? "+" : ""}${fmtInt(Math.round(a.vs_fpm / 10) * 10)}` : "—");
}

// All traffic is drawn on one canvas: a thousand VATSIM pilots as separate map markers (each
// with a label) meant thousands of page elements to move on every zoom, which made the map
// stutter. The canvas ignores the mouse, so it never blocks clicks or hovers on layers under
// it; clicks are matched to the nearest aircraft instead.
// Above everything else on the map (labels, diagrams, weather, ATC), below your own aircraft.
map.createPane("traffic").style.zIndex = 680;
map.getPane("traffic").style.pointerEvents = "none";
const PLANE_PATH = new Path2D("M21 16v-2l-8-5V3.5a1.5 1.5 0 0 0-3 0V9l-8 5v2l8-2.5V19l-2 1.5V22l3.5-1 3.5 1v-1.5L13 19v-5.5z");
const MONO = getComputedStyle(document.documentElement).getPropertyValue("--mono").trim() || "monospace";
const TRAFFIC_LABEL_MIN_ZOOM = 7;
const HIT_PX = 14;

const TrafficCanvas = L.Canvas.extend({
  initialize(options) {
    L.Canvas.prototype.initialize.call(this, options);
    this._sets = new Map();  // name -> { list, style }
    this._hits = [];
  },
  setData(name, list, style) {
    if (list) this._sets.set(name, { list, style }); else this._sets.delete(name);
    if (this._map) this._redrawRequest = this._redrawRequest || L.Util.requestAnimFrame(this._redraw, this);
  },
  _draw() {
    const ctx = this._ctx, map = this._map, b = this._bounds;
    if (!ctx || !b) return;
    const labels = map.getZoom() >= TRAFFIC_LABEL_MIN_ZOOM;
    const mid = map.getCenter().lng;  // near the date line, show aircraft on the side in view
    const taken = [];  // label boxes already drawn, to skip overlapping ones
    this._hits = [];
    ctx.save();
    ctx.font = `600 11px ${MONO}`;
    ctx.textBaseline = "middle";
    ctx.lineJoin = "round";
    for (const { list, style } of this._sets.values()) {
      for (const a of list) {
        const pt = map.latLngToLayerPoint([a.lat, a.lon + shiftNear(a.lon, mid)]);
        if (pt.x < b.min.x - 20 || pt.y < b.min.y - 20 || pt.x > b.max.x + 20 || pt.y > b.max.y + 20) continue;
        this._hits.push({ x: pt.x, y: pt.y, a, style });
        ctx.save();
        ctx.translate(pt.x, pt.y);
        ctx.rotate((a.heading * Math.PI) / 180);
        ctx.translate(-11, -12);  // the path's centre in its 24 x 24 box
        ctx.fillStyle = style.color;
        ctx.strokeStyle = "#0b1220";
        ctx.lineWidth = 1;
        ctx.fill(PLANE_PATH);
        ctx.stroke(PLANE_PATH);
        ctx.restore();
        if (!labels) continue;
        const text = `${a.callsign || a.type || ""} ${trafficAlt(a)}`.trim();
        const w = ctx.measureText(text).width, x = pt.x + 13, y = pt.y;
        if (taken.some((r) => x < r.x + r.w && x + w > r.x && y - 7 < r.y + 14 && y + 7 > r.y)) continue;
        taken.push({ x, y: y - 7, w });
        ctx.lineWidth = 3;
        ctx.strokeStyle = "rgba(0, 0, 0, 0.85)";
        ctx.strokeText(text, x, y);
        ctx.fillStyle = style.labelColor;
        ctx.fillText(text, x, y);
      }
    }
    ctx.restore();
  },
  _redraw() {
    if (mapZooming) { this._redrawRequest = null; return; }  // drawn when the zoom ends: see mapZooming in map.js
    L.Canvas.prototype._redraw.call(this);
  },
  nearest(layerPoint) {
    let best = null, bestD = HIT_PX * HIT_PX;
    for (const h of this._hits) {
      const d = (h.x - layerPoint.x) ** 2 + (h.y - layerPoint.y) ** 2;
      if (d <= bestD) { best = h; bestD = d; }
    }
    return best;
  },
});
const trafficCanvas = new TrafficCanvas({ pane: "traffic", padding: 0.2 }).addTo(map);
trafficCanvas.getPane().firstChild?.style.setProperty("pointer-events", "none");
// The aircraft you clicked: { id, kind, color, ... }. Its card shows under your flight card and its
// route is drawn on the map until you close the card, click an empty part of the map, or leave
// the live view (the card lives there). The map isn't moved: you can look and zoom anywhere
// while an aircraft is selected.
let trafficSel = null;
// An aircraft goes first: clicking one opens its card, whatever is under it on the map (VATSIM ATC
// areas and badges, airport codes...). The click is caught on its way down to those, since the aircraft
// are drawn on a canvas that takes no clicks. Clicking anywhere else closes the cards.
map.getContainer().addEventListener("click", (e) => {
  if (map.dragging.moved() || e.target.closest(".leaflet-control-container, .leaflet-popup")) return;
  if (!pickTraffic(map.mouseEventToLayerPoint(e))) return;
  e.stopImmediatePropagation();  // also from Leaflet's own listener, on this same element
  map.closePopup();
}, true);
map.on("click", () => { closeTrafficCard(); closeAirport(); });
// Open the card of the aircraft at this point on the map, if there's one.
function pickTraffic(layerPoint) {
  const h = view === "map" ? trafficCanvas.nearest(layerPoint) : null;
  if (!h) return false;
  trafficSel = { id: h.a.id, kind: h.style.kind, color: h.style.color };
  $("tc-plan").classList.add("hidden");
  fillTrafficCard(h.a, trafficSel);
  $("trafficcard").classList.remove("hidden");
  $("trafficcard").scrollTop = 0;
  drawSelectedRoute(h.a);
  return true;
}
function closeTrafficCard() {
  setMini($("trafficcard"), false);
  $("tc-plan").classList.add("hidden");
  if (!trafficSel) return;
  trafficSel = null;
  selRouteLayer.clearLayers();
  $("trafficcard").classList.add("hidden");
  renderLegend();
}
$("tc-close").addEventListener("click", closeTrafficCard);
$("tc-plan").addEventListener("click", () => $("tc-plan").classList.toggle("open"));  // the whole route

// ------------------------------------------------- selected aircraft's route
// Behind it (solid, coloured by altitude): where it has actually flown, recorded by the server
// (and for VATSIM pilots by FSTrack's recorder, from their takeoff).
// Ahead of it (dashed): a line to its arrival airport, only when it has one. Departure and
// arrival come from VATSIM's flight plan or MSFS's AI traffic; neither gives the waypoints'
// positions, so lines to airports follow the great circle, as aircraft do.
map.createPane("selroute").style.zIndex = 615;  // just under the traffic canvas
const selRouteLayer = L.layerGroup().addTo(map);
const airportPositions = new Map();  // ICAO -> Promise of { ident, lat, lon } or null

function airportPos(code) {
  if (!code) return Promise.resolve(null);
  if (!airportPositions.has(code)) {
    airportPositions.set(code, fetch(`api/airports/${encodeURIComponent(code)}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((a) => a && { ident: a.ident, lat: a.lat, lon: a.lon })
      .catch(() => { airportPositions.delete(code); return null; }));  // offline: try again next time
  }
  return airportPositions.get(code);
}

// Points along the great circle from a to b ([lat, lon]), every 2 degrees or so. Longitudes
// carry on past ±180 rather than wrapping, so a route over the date line stays one line.
function greatCircle(a, b) {
  const r = Math.PI / 180;
  const [p1, l1, p2, l2] = [a[0] * r, a[1] * r, b[0] * r, b[1] * r];
  const d = 2 * Math.asin(Math.sqrt(Math.sin((p2 - p1) / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin((l2 - l1) / 2) ** 2));
  const n = Math.max(1, Math.ceil(d / r / 2));
  const pts = [[a[0], a[1]]];
  for (let i = 1; i <= n; i++) {
    let lat = b[0], lon = b[1];
    if (d > 1e-9 && i < n) {
      const A = Math.sin((1 - i / n) * d) / Math.sin(d), B = Math.sin((i / n) * d) / Math.sin(d);
      const x = A * Math.cos(p1) * Math.cos(l1) + B * Math.cos(p2) * Math.cos(l2);
      const y = A * Math.cos(p1) * Math.sin(l1) + B * Math.cos(p2) * Math.sin(l2);
      const z = A * Math.sin(p1) + B * Math.sin(p2);
      lat = Math.atan2(z, Math.hypot(x, y)) / r;
      lon = Math.atan2(y, x) / r;
    }
    const prev = pts[pts.length - 1][1];
    pts.push([lat, lon + 360 * Math.round((prev - lon) / 360)]);
  }
  return pts;
}

// The line is rebuilt (airports, recorded trail) every few seconds, and in between only its newest
// end moves, every time the aircraft is drawn, so it stays attached to the aircraft. The recorded
// points (2-3 nm apart for VATSIM) are joined with smooth curves, and the stretch since the last
// one follows the same curve the aircraft is moved along.
const TRAIL_REFRESH_MS = 3000;

// Make a line's longitudes continuous, working back from its last point (where the aircraft is,
// at its real longitude), so a line over the date line doesn't jump across the map.
function unwrapFrom(pts) {
  for (let i = 1; i < pts.length; i++) pts[i][1] += 360 * Math.round((pts[i - 1][1] - pts[i][1]) / 360);
  return pts;
}
// The copies of the world to draw a line on: its own, and the next one over when it runs past the
// date line, so that its far end is also at its real place.
function worldShifts(pts) {
  const lons = pts.map((p) => p[1]), shifts = [0];
  if (lons.some((l) => l > 180)) shifts.push(-360);
  if (lons.some((l) => l < -180)) shifts.push(360);
  return shifts;
}
function unwrapBack(pts) {
  for (let i = pts.length - 2; i >= 0; i--) {
    const next = pts[i + 1][1];
    pts[i] = [pts[i][0], pts[i][1] + 360 * Math.round((next - pts[i][1]) / 360), ...pts[i].slice(2)];
  }
  return pts;
}

// A smooth curve through the points (Catmull-Rom), a point every 0.3 nm or so: no corners.
function smoothLine(pts) {
  if (pts.length < 3) return pts;
  const out = [];
  const cr = (p0, p1, p2, p3, t, j) => 0.5 * (2 * p1[j] + (p2[j] - p0[j]) * t
    + (2 * p0[j] - 5 * p1[j] + 4 * p2[j] - p3[j]) * t * t + (3 * p1[j] - p0[j] - 3 * p2[j] + p3[j]) * t * t * t);
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[Math.max(i - 1, 0)], p1 = pts[i], p2 = pts[i + 1], p3 = pts[Math.min(i + 2, pts.length - 1)];
    const nm = Math.hypot((p2[1] - p1[1]) * 60 * Math.cos((p1[0] * Math.PI) / 180), (p2[0] - p1[0]) * 60);
    const n = Math.max(1, Math.min(8, Math.ceil(nm / 0.3)));
    for (let k = 0; k < n; k++) out.push([cr(p0, p1, p2, p3, k / n, 0), cr(p0, p1, p2, p3, k / n, 1)]);
  }
  out.push(pts[pts.length - 1]);
  return out;
}

// For a VATSIM pilot: points every second along the path it has been moved along since `fromT`.
function recentPath(a, fromT) {
  const e = a.shownAt != null && vatsimMotion.pilots.get(a.id);
  if (!e || e.samples.length < 2) return [];
  const pts = [];
  for (let t = Math.max(fromT, e.samples[0].t); t < a.shownAt; t += 1) {
    const p = pathPosition(e.samples, t);
    pts.push([p.lat, p.lon, p.alt_ft, p.ground]);
  }
  return pts;
}

// Zoomed out, the map shows more than one copy of the world, and an aircraft is drawn on the copy
// nearest the middle: its route goes on that same copy, attached to it.
const asDrawn = (a) => ({ ...a, lon: a.lon + shiftNear(a.lon, map.getCenter().lng) });
// Panned so that the aircraft is now drawn on another copy: its whole route moves over with it.
function moveSelectedRoute(sel, by) {
  for (const p of sel.fixed) p[1] += by;
  const moved = (ll) => (Array.isArray(ll) ? ll.map(moved) : L.latLng(ll.lat, ll.lng + by));
  selRouteLayer.eachLayer((l) => { if (l.setLatLngs) l.setLatLngs(moved(l.getLatLngs())); else l.setLatLng(moved(l.getLatLng())); });
}

async function drawSelectedRoute(a) {
  const sel = trafficSel;
  if (sel.building) return;
  sel.building = true;
  sel.builtAt = Date.now();
  const trail = fetch(`api/trail/${encodeURIComponent(sel.id)}`)
    .then((r) => (r.ok ? r.json() : { points: [] })).then((d) => d.points).catch(() => []);
  // A VATSIM pilot's filed route, placed from its waypoints (FSTrack's server works them out).
  const filed = sel.kind === "vatsim" && a.callsign
    ? fetch(`api/vatsim/route/${encodeURIComponent(a.callsign)}`).then((r) => (r.ok ? r.json() : null)).catch(() => null)
    : Promise.resolve(null);
  const [dep, arr, points, plan] = await Promise.all([airportPos(a.departure), airportPos(a.arrival), trail, filed]);
  await zoomSettled();  // see mapZooming in map.js
  sel.building = false;
  if (trafficSel !== sel) return;  // closed, or another aircraft picked, while we waited
  // VATSIM pilots are drawn a little in the past: leave out the trail they haven't reached yet.
  const at = sel.last?.shownAt ?? a.shownAt;
  const reached = points.filter((t) => at == null || t[2] <= at);
  sel.fixedT = reached.length ? reached[reached.length - 1][2] : -Infinity;
  // Was it in the air when FSTrack first saw it, and which way was it going?
  sel.firstGround = reached.length ? !!reached[0][3] : null;
  sel.firstDir = reached.length > 1
    ? (Math.atan2((reached[1][1] - reached[0][1]) * Math.cos((reached[0][0] * Math.PI) / 180), reached[1][0] - reached[0][0]) * 180) / Math.PI
    : null;
  // Longitudes continuous up to where the aircraft is drawn now, so it meets the moving end.
  const now = asDrawn(sel.last || a);
  sel.lon = now.lon;
  sel.fixed = unwrapBack([...trailCurve(reached), [now.lat, now.lon]]).slice(0, -1).map((p) => [...p]);
  const hadKey = !!sel.fixedLine;
  sel.dep = dep;
  sel.arr = arr;

  selRouteLayer.clearLayers();
  const line = { pane: "selroute", color: sel.color, interactive: false };
  const apMarker = (ap) => L.circleMarker([ap.lat, ap.lon], { pane: "selroute", radius: 4.5, color: sel.color, weight: 2,
    fillColor: "#0b1220", fillOpacity: 1, interactive: false })
    .bindTooltip(esc(ap.ident), { permanent: true, direction: "right", offset: [6, 0], className: "sel-apt-label" })
    .addTo(selRouteLayer);
  sel.estLine = L.polyline([], { ...line, color: "#94a3b8", weight: 2.5, opacity: 0.45, dashArray: "2 5" }).addTo(selRouteLayer);
  // The recorded path (long, set here) and its newest end (short, moved on every frame), both
  // coloured by altitude.
  // Coloured as the logbook colours a flight, from its lowest point to its highest (or the cruise
  // altitude in its VATSIM flight plan, if that's higher).
  const flown = { pane: "selroute", interactive: false, weight: 3, opacity: 1 };
  sel.scale = logScale();
  sel.scale.cruise = (sel.last || a).planned_alt_ft || 0;
  sel.scale.take([...sel.fixed, [0, 0, (sel.last || a).alt_ft]]);
  sel.fixedLine = new AltLine(selRouteLayer, flown, sel.scale);
  sel.fixedLine.set(sel.fixed);
  sel.behindLine = new AltLine(selRouteLayer, flown, sel.scale);
  const planPts = drawFiledRoute(plan, now);
  // Without a filed route that could be placed: a straight dashed line on to the arrival airport.
  sel.aheadLine = arr && !planPts ? L.polyline([], { ...line, color: "#cbd5e1", weight: 2, opacity: 0.6, dashArray: "6 6" }).addTo(selRouteLayer) : null;
  sel.depMarker = dep ? apMarker(dep) : null;
  sel.arrMarker = arr ? apMarker(arr) : null;
  updateSelectedRoute(sel.last || a);
  if (!hadKey) renderLegend();
}

// The route a VATSIM pilot filed, as a thin solid line through its waypoints (named once zoomed
// in, like your own plan's), with the route text on the card. Returns the points, or null when
// there's nothing to draw.
function drawFiledRoute(plan, a) {
  const box = $("tc-plan");
  box.textContent = plan?.route || "";
  box.classList.toggle("hidden", !plan?.route);
  const fixes = plan?.points || [];
  if (fixes.length < 3 && !(fixes.length === 2 && plan.route)) return null;
  const pts = [];
  fixes.forEach((f, i) => { const prev = i ? pts[i - 1][1] : f.lon; pts.push([f.lat, f.lon + 360 * Math.round((prev - f.lon) / 360)]); });
  // On the copy of the world where it passes closest to the aircraft.
  const off = (s) => Math.min(...pts.map((p) => Math.abs(p[1] + s - a.lon)));
  const shift = pts.map((p) => shiftNear(p[1], a.lon)).reduce((x, y) => (off(y) < off(x) ? y : x));
  for (const p of pts) p[1] += shift;
  L.polyline(pts, { pane: "selroute", color: "#cbd5e1", weight: 2, opacity: 0.6, interactive: false }).addTo(selRouteLayer);
  fixes.forEach((f, i) => {
    if (i === 0 || i === fixes.length - 1) return;  // the airports have their own markers
    L.circleMarker(pts[i], { pane: "selroute", radius: 2.5, color: "#cbd5e1", weight: 1.5, fillColor: "#0b1220", fillOpacity: 1, interactive: false })
      .bindTooltip(esc(f.ident), { permanent: true, direction: "right", offset: [5, 0], className: "wpt-label other" })
      .addTo(selRouteLayer);
  });
  return pts;
}

// Move the line's newest end to where the aircraft is drawn now. Cheap: runs on every frame.
// Behind the aircraft: what was really flown, at full strength. If FSTrack first saw it in the air,
// away from its departure airport, the part before that is unknown: an estimate is drawn, fainter,
// leaving the airport and bending smoothly into the start of the real path along the direction
// the aircraft was flying, so there's no sharp corner where the two meet. A trail that starts on
// the ground away from the departure airport gets no estimate: it was seen after landing, and a
// line from the departure airport would only cut across the airport. The dashed line ahead goes
// once the aircraft has landed at its arrival airport.
const ROUTE_AIRPORT_NM = 3;  // a recorded path starting this close to the departure airport started there
const ARRIVED_NM = 5;
function showIf(layer, on) {
  if (!layer) return;
  if (on) selRouteLayer.addLayer(layer); else selRouteLayer.removeLayer(layer);
}

// From the airport along the great circle to a point a little before `start` on its course
// `dir`, then into `start` along that course, smoothed into one curve. Ends at `start`.
function estimatedPath(dep, start, dir) {
  const dist = distNm(dep, start);
  const k = Math.max(Math.cos((start.lat * Math.PI) / 180), 0.01);
  const toStart = (Math.atan2((((start.lon - dep.lon + 900) % 360) - 180) * k, start.lat - dep.lat) * 180) / Math.PI;
  const turn = Math.abs(((dir - toStart + 540) % 360) - 180);
  if (dir == null || turn > 120 || dist < 2) return greatCircle([dep.lat, dep.lon], [start.lat, start.lon]);
  const lead = Math.min(30, dist / 3), h = (dir * Math.PI) / 180;
  const before = [start.lat - (lead * Math.cos(h)) / 60, start.lon - (lead * Math.sin(h)) / 60 / k];
  const pts = [...greatCircle([dep.lat, dep.lon], before), [start.lat, start.lon]];
  return smoothLine(unwrapBack(pts));
}

function updateSelectedRoute(a) {
  const sel = trafficSel;
  if (!sel || mapZooming) return;  // brought up to date when the map stops moving (moveend, below)
  sel.last = a;
  if (!sel.behindLine) return;
  a = asDrawn(a);
  const by = 360 * Math.round((a.lon - sel.lon) / 360);
  if (by) moveSelectedRoute(sel, by);
  sel.lon = a.lon;
  const here = [a.lat, a.lon, a.alt_ft, !!a.on_ground];
  const fixedEnd = sel.fixed.length ? [sel.fixed[sel.fixed.length - 1]] : [];
  const tail = unwrapBack([...fixedEnd, ...recentPath(a, sel.fixedT), here]);
  // A new lowest or highest point (or flight plan altitude) changes the colours of the whole path.
  if (sel.scale.take([here]) | sel.scale.setCruise(a.planned_alt_ft)) {
    sel.fixedLine.set(sel.fixed);
    renderLegend();
  }
  sel.behindLine.set(tail.length > 1 ? tail : []);
  const first = sel.fixed.length ? sel.fixed[0] : tail[0];
  const start = { lat: first[0], lon: first[1] };
  const fromDep = sel.dep && distNm(sel.dep, start) <= ROUTE_AIRPORT_NM;
  const est = sel.dep && !fromDep && !(sel.firstGround ?? a.on_ground)
    ? estimatedPath(sel.dep, start, sel.firstDir ?? a.heading) : [];
  if (est.length) {  // shift it so it ends exactly at the start of the recorded path
    const shift = first[1] - est[est.length - 1][1];
    for (const p of est) p[1] += shift;
  }
  sel.estLine.setLatLngs(est);
  // Its departure airport is marked once it has left (never with a line to the airport's centre:
  // the recorded path already starts where the aircraft really was, at its gate or the runway).
  showIf(sel.depMarker, est.length > 0 || (fromDep && distNm(sel.dep, a) > ROUTE_AIRPORT_NM));
  sel.depMarker?.setLatLng(est.length ? est[0] : [sel.dep.lat, sel.dep.lon + 360 * Math.round((first[1] - sel.dep.lon) / 360)]);
  const arrived = sel.arr && a.on_ground && distNm(sel.arr, a) <= ARRIVED_NM;
  showIf(sel.aheadLine, sel.arr && !arrived);
  showIf(sel.arrMarker, sel.arr && !arrived);
  if (sel.arr && !arrived) {
    const ahead = greatCircle(here, [sel.arr.lat, sel.arr.lon]);
    sel.aheadLine?.setLatLngs(ahead);
    sel.arrMarker.setLatLng(ahead[ahead.length - 1]);  // at the longitude the line ends at, past ±180 if it crosses
  }
}
map.on("moveend", () => { if (trafficSel?.last) updateSelectedRoute(trafficSel.last); });
map.on("mousemove", (e) => {
  map.getContainer().classList.toggle("over-traffic", !!trafficCanvas.nearest(e.layerPoint));
});

// Same interface for both traffic layers; `layer` is the (empty) layer the layers menu toggles.
function trafficRenderer(kind, layer, color, labelColor) {
  return {
    clear() {
      trafficCanvas.setData(kind, null);
      if (trafficSel?.kind === kind) closeTrafficCard();  // its route goes too
    },
    render(list) {
      if (!map.hasLayer(layer)) return;
      trafficCanvas.setData(kind, list || [], { color, labelColor, kind });
      if (trafficSel?.kind === kind) {  // keep its card and route up to date
        const sel = trafficSel;
        const a = (list || []).find((x) => x.id === sel.id);
        if (a) {
          fillTrafficCard(a, sel);
          updateSelectedRoute(a);
          if (Date.now() - (sel.builtAt || 0) >= TRAIL_REFRESH_MS) drawSelectedRoute(a);
        }
      }
    },
  };
}

const trafficLayer = L.layerGroup();
// All traffic is white, sim and VATSIM alike: amber was hard to see against the yellow taxiway
// signs and lines of airport diagrams, and one colour for every aircraft reads most clearly.
const TRAFFIC_COLOR = "#f8fafc", TRAFFIC_LABEL = "#ffffff";
const simTraffic = trafficRenderer("sim", trafficLayer, TRAFFIC_COLOR, TRAFFIC_LABEL);
function renderTraffic(list) { simTraffic.render(list); }

const VATSIM_ATTR = 'Traffic &amp; ATC: <a href="https://vatsim.net">VATSIM</a>';
const vatsimLayer = L.layerGroup([], { attribution: VATSIM_ATTR });
const vatsimTraffic = trafficRenderer("vatsim", vatsimLayer, TRAFFIC_COLOR, TRAFFIC_LABEL);
let vatsimTimer = null;
let vatsimHave = null;  // { box, updated } of the pilots the map has, to ask only for changes
async function refreshVatsim() {
  if (!map.hasLayer(vatsimLayer)) return;
  const b = map.getBounds().pad(0.25);
  const box = [b.getSouth(), b.getWest(), b.getNorth(), b.getEast()].join();
  const q = new URLSearchParams({ south: b.getSouth(), west: b.getWest(), north: b.getNorth(), east: b.getEast() });
  if (vatsimHave?.box === box) q.set("since", vatsimHave.updated);
  try {
    const r = await fetch(`api/vatsim?${q}`);
    if (!r.ok) throw new Error();
    const d = await r.json();
    vatsimMotion.clock(d.now);
    if (d.unchanged) return;
    vatsimMotion.feedArrived(d.updated, d.now, vatsimHave !== null && vatsimHave.updated !== d.updated);
    vatsimHave = { box, updated: d.updated };
    // On VATSIM you're in the feed too: don't draw a second copy of yourself. The feed lags up to
    // ~30 s, so allow for the distance flown since; take only the closest match (or your callsign).
    const me = lastSnapshot?.telemetry;
    let pilots = d.pilots;
    if (me) {
      const reach = 1500 + (me.ground_speed_kt || 0) * 0.514 * 30;
      const mine = (lastSnapshot?.plan?.callsign || "").toUpperCase();
      let twin = null, twinDist = Infinity;
      for (const p of pilots) {
        const dist = map.distance([p.lat, p.lon], [me.lat, me.lon]);
        if (mine && p.callsign?.toUpperCase() === mine && dist < 100e3) { twin = p; break; }
        if (dist < reach && dist < twinDist && Math.abs(p.alt_ft - me.alt_ft) < 1500) { twin = p; twinDist = dist; }
      }
      pilots = pilots.filter((p) => p !== twin);
    }
    vatsimMotion.update(pilots, d.updated);
    setMapStatus("vatsim", d.total > d.pilots.length ? `VATSIM: showing ${d.pilots.length} of ${d.total}, zoom in for all` : null);
  } catch {
    setMapStatus("vatsim", "VATSIM unavailable");
  }
}
onMapMoved(refreshVatsim, 1500);

// VATSIM publishes each pilot's position about every 15 s, and only the latest. Pilots are drawn
// moving along the path between their real reported positions, played back a little behind real
// time so that there's always a next real position to move towards: nothing is guessed, so they
// stay on the path they actually flew. Between two reports the path bends to match the heading
// and speed at each end, so turns look like turns.
//
// How far behind is measured, not fixed: the time between a pilot's report and VATSIM building
// the feed, plus the 15 s until the next feed, plus how late feeds reach FSTrack (VATSIM's
// servers make each feed available about 15-20 s after building it; FSTrack checks every 3 s).
const VATSIM_FRAME_MS = 100;
const VATSIM_FEED_S = 15;
const vatsimEpoch = (iso) => (iso ? Date.parse(`${iso.slice(0, 19)}Z`) / 1000 : NaN);
const vatsimMotion = {
  pilots: new Map(),  // id -> { p: latest data, samples: real positions, oldest first, with t (Unix s) }
  offset: 0,  // FSTrack's clock minus this device's, s
  pickup: 20,  // how long after VATSIM builds a feed FSTrack has it, s (measured; this is a typical start)
  lag: null,  // how far behind FSTrack's clock pilots are drawn, s; eases towards target
  target: null,
  last: 0,
  clock(serverNow) { if (serverNow) this.offset = serverNow - Date.now() / 1000; },
  now() { return Date.now() / 1000 + this.offset; },
  // A new feed seen while checking for one tells us how late feeds arrive.
  feedArrived(updated, serverNow, fresh) {
    const late = serverNow - vatsimEpoch(updated);
    if (fresh && late > 0 && late < 60) this.pickup = 0.7 * this.pickup + 0.3 * late;
  },
  update(list, updated) {
    const built = vatsimEpoch(updated);
    const next = new Map(), spread = [];
    for (const p of list) {
      const t = p.reported ?? built;
      const old = this.pilots.get(p.id);
      let samples = old ? old.samples : p.prev ? [{ ...p.prev, ground: !!p.on_ground, t: p.prev.reported }] : [];
      const s = { lat: p.lat, lon: p.lon, alt_ft: p.alt_ft, heading: p.heading, ground_speed_kt: p.ground_speed_kt, ground: !!p.on_ground, t };
      const lastS = samples[samples.length - 1];
      if (!lastS || !(lastS.t > 0)) samples = [s];
      else if (t > lastS.t) {
        // A jump much further than its speed allows is a reconnect or a slew: start again there.
        const maxNm = (Math.max(p.ground_speed_kt, lastS.ground_speed_kt, 60) * (t - lastS.t)) / 3600 * 2 + 5;
        samples = distNm(lastS, s) > maxNm ? [s] : [...samples, s].slice(-5);
      }
      next.set(p.id, { p, samples });
      if (!p.on_ground && p.reported && built > 0) spread.push(built - p.reported);
    }
    this.pilots = next;
    if (spread.length) {  // late enough for 9 in 10 pilots to have their next report in time
      spread.sort((x, y) => x - y);
      this.target = Math.max(0, spread[Math.floor(spread.length * 0.9)]) + VATSIM_FEED_S + this.pickup + 2;
      if (this.lag == null) this.lag = this.target;
    }
    this.frame();
  },
  frame() {
    if (!map.hasLayer(vatsimLayer) || document.hidden || this.lag == null) return;
    const wall = Date.now() / 1000;
    const dt = Math.min(wall - (this.last || wall), 1);
    this.last = wall;
    // Change speed gently (at most 20 %) to reach a new lag, so nobody visibly jumps.
    this.lag += Math.max(-0.2 * dt, Math.min(0.2 * dt, this.target - this.lag));
    const at = this.now() - this.lag;
    const list = [];
    for (const { p, samples } of this.pilots.values()) list.push({ ...p, ...pathPosition(samples, at), shownAt: at });
    vatsimTraffic.render(list);
  },
  clear() { this.pilots.clear(); this.lag = null; this.last = 0; },
};
setInterval(() => vatsimMotion.frame(), VATSIM_FRAME_MS);

function distNm(a, b) {
  const k = Math.cos((a.lat * Math.PI) / 180);
  const dLon = ((b.lon - a.lon + 540) % 360) - 180;
  return Math.hypot(dLon * 60 * k, (b.lat - a.lat) * 60);
}

// Where an aircraft was at time `at`, on the path through its reported positions `samples`.
function pathPosition(samples, at) {
  const first = samples[0], lastS = samples[samples.length - 1];
  const hold = (s) => ({ lat: s.lat, lon: s.lon, alt_ft: s.alt_ft, heading: s.heading, ground: s.ground });
  if (samples.length < 2 || at <= first.t) return hold(first);
  if (at >= lastS.t) return hold(lastS);
  let i = 0;
  while (samples[i + 1].t <= at) i++;
  const A = samples[i], B = samples[i + 1];
  return pathBetween(A, B, (at - A.t) / (B.t - A.t));
}

// The point a fraction f of the way from report A to report B (each with lat, lon, heading,
// ground_speed_kt, t): a cubic (Hermite) curve in miles on a local flat map, leaving A along
// A's heading and speed and arriving at B along B's, so turns and taxi bends are curves. A
// straight line if those don't fit the distance between them at all.
function pathBetween(A, B, f) {
  const span = Math.max(B.t - A.t, 0.001);
  const k = Math.cos((A.lat * Math.PI) / 180);
  const bx = ((((B.lon - A.lon + 540) % 360) - 180) * 60) * k, by = (B.lat - A.lat) * 60;
  const chord = Math.hypot(bx, by);
  const vel = (s) => {
    const nm = ((s.ground_speed_kt || 0) * span) / 3600, h = (s.heading * Math.PI) / 180;
    return [nm * Math.sin(h), nm * Math.cos(h)];
  };
  let [ax1, ay1] = vel(A), [bx1, by1] = vel(B);
  // A U-turn's path is ~1.6 times the gap between its ends, so allow well over that.
  const curve = chord > 0.005 && Math.hypot(ax1, ay1) < chord * 3 + 0.2 && Math.hypot(bx1, by1) < chord * 3 + 0.2;
  if (!curve) { ax1 = bx; ay1 = by; bx1 = bx; by1 = by; }  // the curve's straight-line case
  const f2 = f * f, f3 = f2 * f;
  const h10 = f3 - 2 * f2 + f, h01 = -2 * f3 + 3 * f2, h11 = f3 - f2;
  const x = h10 * ax1 + h01 * bx + h11 * bx1, y = h10 * ay1 + h01 * by + h11 * by1;
  const d10 = 3 * f2 - 4 * f + 1, d01 = -6 * f2 + 6 * f, d11 = 3 * f2 - 2 * f;
  const dx = d10 * ax1 + d01 * bx + d11 * bx1, dy = d10 * ay1 + d01 * by + d11 * by1;
  const lon = A.lon + x / 60 / Math.max(k, 0.01);
  return {
    lat: A.lat + y / 60,
    lon: ((lon + 540) % 360) - 180,
    alt_ft: A.alt_ft == null || B.alt_ft == null ? A.alt_ft ?? B.alt_ft : A.alt_ft + (B.alt_ft - A.alt_ft) * f,
    ground: f < 0.5 ? A.ground : B.ground,
    heading: Math.hypot(dx, dy) > 1e-6 ? ((Math.atan2(dx, dy) * 180) / Math.PI + 360) % 360 : B.heading,
  };
}

// A recorded trail ([lat, lon, t, ground, heading, kt, ft] points) as a dense line along the same
// curves, [lat, lon, ft, on ground]: a point every ~40 m, at most 16 between two recorded points.
function trailCurve(points) {
  const pts = points.map((p) => ({ lat: p[0], lon: p[1], t: p[2], ground: !!p[3], heading: p[4] ?? 0, ground_speed_kt: p[5] ?? 0,
    alt_ft: p[6] ?? null }));
  const out = [];
  for (let i = 0; i < pts.length - 1; i++) {
    const A = pts[i], B = pts[i + 1];
    const arc = Math.max(distNm(A, B), ((A.ground_speed_kt + B.ground_speed_kt) / 2) * (B.t - A.t) / 3600);
    const n = Math.max(1, Math.min(16, Math.ceil(arc / 0.02)));
    for (let j = 0; j < n; j++) {
      const p = j ? pathBetween(A, B, j / n) : A;
      out.push([p.lat, p.lon, p.alt_ft, p.ground]);
    }
  }
  const z = pts[pts.length - 1];
  if (z) out.push([z.lat, z.lon, z.alt_ft, z.ground]);
  return out;
}

map.on("overlayadd overlayremove", (e) => {
  const on = e.type === "overlayadd";
  if (e.layer === trafficLayer) {
    simTraffic.clear();
    if (on) simTraffic.render(lastSnapshot?.traffic);
  } else if (e.layer === vatsimLayer) {
    vatsimTraffic.clear();
    vatsimMotion.clear();
    vatsimHave = null;
    clearInterval(vatsimTimer);
    // Asking every 2 s picks up each new feed soon after FSTrack has it. When nothing has
    // changed the answer is a few bytes.
    if (on) { refreshVatsim(); vatsimTimer = setInterval(refreshVatsim, 2e3); } else setMapStatus("vatsim", null);
  }
});

addOverlay(trafficLayer, "Sim traffic", true);
addOverlay(vatsimLayer, "VATSIM pilots", false);
