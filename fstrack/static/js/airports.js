// Runways, airport codes on the map and the airport card.
"use strict";

// ----------------------------------------------------------------- runways
const runwayLayer = L.layerGroup();
addOverlay(runwayLayer, "Runways", true);
let runwayData = [], runwayBox = null;
const RUNWAY_MIN_ZOOM = 11;

function plannedRunway(r) {
  if (!currentPlan) return false;
  return [currentPlan.origin, currentPlan.destination].some((a) =>
    a.icao === r.airport && a.plan_rwy && (r.le === a.plan_rwy || r.he === a.plan_rwy));
}

function drawRunways() {
  runwayLayer.clearLayers();
  const z = map.getZoom();
  if (z < RUNWAY_MIN_ZOOM) return;
  const lat = map.getCenter().lat;
  const metersPerPx = (156543.03 * Math.cos((lat * Math.PI) / 180)) / 2 ** z;
  for (const r of runwayData) {
    const planned = plannedRunway(r);
    const widthPx = Math.max(3, ((r.width_ft || 100) * 0.3048) / metersPerPx);
    L.polyline([[r.le_lat, r.le_lon], [r.he_lat, r.he_lon]], {
      color: planned ? "#f0abfc" : "#94a3b8", weight: widthPx, opacity: 0.9, lineCap: "butt",
    }).bindTooltip(`${esc(r.airport)} ${esc(r.le)}/${esc(r.he)} · ${fmtInt(r.length_ft)} ft · ${esc(r.surface)}`)
      .addTo(runwayLayer);
    if (z >= 13) {
      for (const [id, la, lo] of [[r.le, r.le_lat, r.le_lon], [r.he, r.he_lat, r.he_lon]]) {
        L.marker([la, lo], { interactive: false, icon: L.divIcon({ className: "rwy-label", html: esc(id), iconSize: null }) })
          .addTo(runwayLayer);
      }
    }
  }
}

async function refreshRunways() {
  if (!map.hasLayer(runwayLayer)) return;
  if (map.getZoom() < RUNWAY_MIN_ZOOM) { runwayData = []; runwayBox = null; drawRunways(); return; }
  const visible = map.getBounds();
  if (!runwayBox || !runwayBox.contains(visible)) {
    const box = visible.pad(0.5);
    const q = new URLSearchParams({ south: box.getSouth(), west: box.getWest(), north: box.getNorth(), east: box.getEast() });
    try {
      const r = await fetch(`api/runways?${q}`);
      if (!r.ok) return;
      runwayData = await r.json();
      runwayBox = box;
    } catch { return; }
  }
  drawRunways();
}
onMapMoved(refreshRunways, 500);

// ----------------------------------------------------------- airport codes
// Every airport with an ICAO code, as a dot with the code under it, once zoomed in over the area
// (further out they'd clutter the map); major airports' show from a region's size. Where they'd run into each other the bigger airport's is
// shown, and the others as you zoom in. Clicking one opens its card.
let airportCodes = [];  // [code, lat, lon, size (0 large - 3 seaplane base)], biggest first
const CODE_MIN_ZOOM = [7, 10, 10, 10];  // by size: major airports first
const MAX_CODES = 900;
map.createPane("apcodes").style.zIndex = 610;  // over lines and markers, under traffic
const codesBox = L.DomUtil.create("div", "ap-codes leaflet-zoom-hide", map.getPane("apcodes"));
const CodesLayer = L.Layer.extend({
  onAdd() { codesBox.hidden = false; loadAirportCodes(); drawAirportCodes(); },
  onRemove() { codesBox.hidden = true; },
});
const codesLayer = new CodesLayer();
let codesLoading = false;
let logEnds = [];  // the logbook flight on the map: its airports
async function loadAirportCodes() {
  if (airportCodes.length || codesLoading) return;
  codesLoading = true;
  try { const r = await fetch("api/airport-codes"); if (r.ok) airportCodes = await r.json(); } catch {}
  codesLoading = false;
  if (airportCodes.length) drawAirportCodes();
  else setTimeout(loadAirportCodes, 5000);  // FSTrack is still loading (or downloading) its airport data
}
function drawAirportCodes() {
  if (!map.hasLayer(codesLayer)) return;
  const z = map.getZoom(), view_ = map.getBounds().pad(0.25), mid = map.getCenter().lng;
  const [s, n, w, e] = [view_.getSouth(), view_.getNorth(), view_.getWest(), view_.getEast()];
  const gap = 4, cells = new Map(), out = [];  // cells: what's taken, by 64 px squares
  // Your route's airports (or the logbook flight's) and the one you clicked come first.
  const f = lastSnapshot?.flight;
  const mine = new Set([airportSel?.code, ...(view === "logflight" ? logEnds : [currentPlan?.origin?.icao, currentPlan?.destination?.icao, f?.flight_id && f.dep_ident])]);
  for (const [code, lat, lon0, size] of [...airportCodes.filter((a) => mine.has(a[0])), ...airportCodes.filter((a) => !mine.has(a[0]))]) {
    if (z < CODE_MIN_ZOOM[size]) continue;
    if (lat < s || lat > n) continue;
    const lon = lon0 + shiftNear(lon0, mid);
    if (lon < w || lon > e) continue;
    const p = map.latLngToLayerPoint([lat, lon]);
    const box = [p.x - 18 - gap, p.y - 5 - gap, p.x + 18 + gap, p.y + 19 + gap];
    const [x0, y0, x1, y1] = box.map((v) => Math.floor(v / 64));
    let free = true;
    for (let x = x0; x <= x1 && free; x++) for (let y = y0; y <= y1 && free; y++) {
      free = !(cells.get(`${x},${y}`) || []).some((b) => box[0] < b[2] && box[2] > b[0] && box[1] < b[3] && box[3] > b[1]);
    }
    if (!free) continue;
    for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) {
      const k = `${x},${y}`;
      if (cells.has(k)) cells.get(k).push(box); else cells.set(k, [box]);
    }
    out.push(`<button type="button" tabindex="-1" data-code="${esc(code)}" class="s${size}${code === airportSel?.code ? " on" : ""}" style="left:${Math.round(p.x)}px;top:${Math.round(p.y)}px"><i></i>${esc(code)}</button>`);
    if (out.length >= MAX_CODES) break;
  }
  codesBox.innerHTML = out.join("");
}
onMapMoved(drawAirportCodes, 150);
codesBox.addEventListener("click", (e) => {
  const b = e.target.closest("button[data-code]");
  // An aircraft over the code goes first, and a drag that happens to end on a code isn't a click.
  if (!b || map.dragging.moved() || (view === "map" && trafficCanvas.nearest(map.mouseEventToLayerPoint(e)))) return;
  e.stopPropagation();
  openAirport(b.dataset.code);
});

// The card of the airport you clicked: frequencies and ATIS, from SayIntentions and from VATSIM.
let airportSel = null;  // { code, info (FSTrack's own airport data), si (SayIntentions' answer), vs (who's on VATSIM) }
const AP_TAB_KEY = "fstrack.airportTab";
let apTab = ["atis", "vatsim", "vatis"].includes(localStorage.getItem(AP_TAB_KEY)) ? localStorage.getItem(AP_TAB_KEY) : "freq";
const getJson = (url) => fetch(url).then((r) => (r.ok ? r.json() : null)).catch(() => null);
function openAirport(code) {
  const sel = airportSel = { code, info: undefined, si: undefined };
  codesBox.querySelectorAll("button").forEach((b) => b.classList.toggle("on", b.dataset.code === code));
  $("airportcard").classList.remove("hidden");
  $("airportcard").scrollTop = 0;
  renderAirport();
  getJson(`api/airports/${encodeURIComponent(code)}`).then((d) => { sel.info = d; if (airportSel === sel) renderAirport(); });
  loadAirport(sel);
}
// Only what the open tab shows is asked for.
const onVatsimTab = () => apTab === "vatsim" || apTab === "vatis";
const loadAirport = (sel) => (onVatsimTab() ? loadAirportVatsim(sel) : loadAirportSI(sel));
async function loadAirportVatsim(sel) {
  const d = await getJson(`api/vatsim/airport/${encodeURIComponent(sel.code)}`);
  sel.vs = d || sel.vs || { problem: true };
  if (airportSel === sel) renderAirport();
}
async function loadAirportSI(sel) {
  const d = await getJson(`api/sayintentions/airport/${encodeURIComponent(sel.code)}`);
  sel.si = d || sel.si || { problem: "FSTrack didn't answer." };
  if (airportSel !== sel) return;
  renderAirport();
  if (sel.si.more) setTimeout(() => { if (airportSel === sel) loadAirportSI(sel); }, 1500);  // which runway or altitudes each is for
}
setInterval(() => { if (airportSel && !document.hidden && MAP_VIEWS.has(view)) loadAirport(airportSel); }, 60000);
function closeAirport() {
  if (!airportSel) return;
  airportSel = null;
  setMini($("airportcard"), false);
  $("airportcard").classList.add("hidden");
  codesBox.querySelector("button.on")?.classList.remove("on");
}
// Frequencies grouped by what they're for: [{ type, name, freq, sector, lo, hi }]. The ones known to
// be for a runway or a range of altitudes say so; the rest of a group are listed together.
function freqGroups(list) {
  const groups = new Map();
  for (const f of list) {
    const k = FREQ_KINDS[freqKind(f.type, f.name)][0], freq = siFreq(f.freq);
    if (!groups.has(k)) groups.set(k, new Map());
    const g = groups.get(k);
    if (!g.has(freq)) g.set(freq, { ...f, freq });  // some are listed twice
  }
  // Approach and departure mostly share their frequencies: one list, instead of the same one twice.
  const app = groups.get("app"), dep = groups.get("dep");
  if (groups.has("appdep") || (app && dep && [...dep.keys()].some((f) => app.has(f)))) {
    const all = new Map(groups.get("appdep"));
    for (const [g, other, only] of [[app, dep, "Approach only"], [dep, app, "Departure only"]]) {
      for (const [freq, f] of g || []) if (!all.has(freq)) all.set(freq, { ...f, only: other && !other.has(freq) ? only : "" });
    }
    groups.delete("app"); groups.delete("dep");
    groups.set("appdep", all);
  }
  const ft = (n) => `${fmtInt(Math.round(n / 100) * 100)} ft`;
  const radar = new Set(["app", "dep", "appdep", "ctr"]);
  const forWhat = (k, f) => {
    const { lo, hi } = f, parts = [];
    if (f.sector) parts.push(f.sector.replace(/\bRWYS?\b/gi, "Runway"));
    if (radar.has(k) && lo != null && hi != null) {
      if (lo <= 0 && hi < 60000) parts.push(`Below ${ft(hi)}`);
      else if (lo > 0) parts.push(hi < 60000 ? `${ft(lo)} to ${ft(hi)}` : `Above ${ft(lo)}`);
    }
    if (f.only) parts.push(f.only);
    if (!parts.length && (k === "other" || k === "info")) parts.push(f.name || f.type);
    return parts.filter(Boolean).join(" · ");
  };
  return FREQ_KINDS.filter(([k]) => groups.has(k)).map(([k, , title, about]) => {
    const all = [...groups.get(k).values()].map((f) => ({ ...f, what: forWhat(k, f) }));
    const said = all.filter((f) => f.what).sort((a, b) => (radar.has(k) ? (a.lo ?? 1e6) - (b.lo ?? 1e6) : 0)), rest = all.filter((f) => !f.what);
    const single = all.length === 1 && rest.length === 1;
    const calls = k === "atis" ? [] : [...new Set(all.map((f) => f.call).filter(Boolean))];
    const call = calls.length && calls.length < 3 ? ` Call them “${esc(calls.join("” or “"))}”.` : "";
    return `<section class="ap-group"><header><h3>${title}</h3>${single ? `<b>${esc(rest[0].freq)}</b>` : ""}</header><p>${about}${call}</p>
      ${said.map((f) => `<div class="ap-freq"><span>${esc(f.what)}</span><b>${esc(f.freq)}</b></div>`).join("")}
      ${!single && rest.length ? `<div class="ap-rest">${said.length ? "<span>Also used</span>" : ""}${rest.map((f) => `<b>${esc(f.freq)}</b>`).join("")}</div>
        ${rest.length > 1 && k !== "atis" ? `<p class="ap-hint">ATC tells you which one to use.</p>` : ""}` : ""}</section>`;
  }).join("");
}
function vatsimTab(code, d) {
  if (!d) return `<p class="muted small">Asking VATSIM…</p>`;
  if (d.problem) return `<p class="muted small">VATSIM didn't answer. FSTrack tries again in a minute.</p>`;
  const infoBox = (a) => `<p class="ap-atis">${esc(a.info.split("\n").join(" "))}</p>`;
  if (apTab === "vatis") {
    const kind = { A: "Arrival ATIS", D: "Departure ATIS" };
    return d.atis.map((a) => `<section class="ap-group"><header><h3>${kind[a.callsign.split("_").slice(1, -1)[0]] || "ATIS"}${a.atis_code ? ` · Information ${esc(a.atis_code)}` : ""}</h3><b>${esc(siFreq(a.frequency))}</b></header>
      ${a.info ? infoBox(a) : `<p>On the air, but its text isn't published.</p>`}</section>`).join("")
      || `<p class="muted small">No VATSIM ATIS is online for ${esc(code)} right now.</p>`;
  }
  const row = (c) => {
    const [, , title, about] = FREQ_KINDS[freqKind(c.callsign.endsWith("_DEP") ? "DEP" : c.facility === "FSS" ? "CTR" : c.facility)];
    return `<section class="ap-group"><header><h3>${c.facility === "FSS" ? "Flight service / oceanic" : title}</h3><b>${esc(siFreq(c.frequency))}</b></header>
      <p><span class="mono">${esc(c.callsign)}</span>${c.online_since ? ` · online for ${onlineFor(c.online_since)}` : ""}</p><p>${about}</p></section>`;
  };
  const local = d.controllers.some((c) => ["DEL", "GND", "TWR"].includes(c.facility));
  return `<h3 class="si-h">Online now</h3>`
    + (d.controllers.length ? (local ? "" : `<p class="muted small">Nobody is on at the airport itself. The controllers below cover the airspace around it.</p>`) + d.controllers.map(row).join("")
      : `<p class="muted small">No VATSIM controllers are online for ${esc(code)} right now: use UNICOM.</p>`)
    + `<h3 class="si-h">No controller online</h3><section class="ap-group"><header><h3>UNICOM</h3><b>122.800</b></header>
      <p>Where no controller covers you, tell other pilots here what you're doing.</p></section>`;
}
function renderAirport() {
  const { code, info, si: d } = airportSel;
  $("ap-code").textContent = code;
  $("ap-mini").innerHTML = `<b>${esc(code)}</b>${esc(info?.name || "")}`;
  $("ap-name").textContent = info ? [info.name, info.municipality, info.country].filter(Boolean).join(" · ") : "";
  document.querySelectorAll(".ap-tabs .fc-tab").forEach((b) => {
    b.classList.toggle("active", b.dataset.ap === apTab);
    b.setAttribute("aria-selected", String(b.dataset.ap === apTab));
  });
  const why = {
    key: `Add your SayIntentions developer key in <button class="linkbtn" data-goto="settings" type="button">Settings</button> to see this airport's frequencies and ATIS.`,
    flight: "Start a SayIntentions flight on this PC once, so FSTrack can look up airports with your account.",
    account: `Add your SayIntentions account key in <button class="linkbtn" data-goto="settings" type="button">Settings</button> to see this airport's frequencies and ATIS.`,
  };
  const problem = d?.problem ? `<p class="muted small">${why[d.problem] || esc(d.problem)}</p>` : "";
  let html;
  if (onVatsimTab()) html = vatsimTab(code, airportSel.vs);
  else if (!d) html = `<p class="muted small">Asking SayIntentions…</p>`;
  else if (apTab === "atis") {
    html = problem || (d.atis ? `<p class="ap-atis">${esc(d.atis)}</p>` : `<p class="muted small">SayIntentions has no ATIS for ${esc(code)}.</p>`)
      + (d.active_runway ? `<div class="ap-freq"><span>Runway in use</span><b>${esc(d.active_runway)}</b></div>` : "")
      + (d.metar ? `<p class="mono small muted">${esc(d.metar)}</p>` : "");
  } else {
    if (d.comms?.length) html = freqGroups(d.comms.map((c) => ({ type: c.type, name: c.name || c.callsign, freq: c.freq, call: c.name, sector: c.sector, lo: c.lo, hi: c.hi })));
    else {
      // Nothing from SayIntentions: the airport's published frequencies, and say so. What a
      // frequency is for can be in brackets: "BOEING TOWER (Rwy 14L/32R)".
      const real = (info?.freqs || []).map((f) => ({ type: f.type, name: f.description, freq: f.mhz, sector: /\(([^)]+)\)/.exec(f.description || "")?.[1] }));
      html = (problem || `<p class="muted small">SayIntentions has no frequencies for ${esc(code)}.</p>`)
        + (real.length ? `<h3 class="si-h">Published frequencies (not from SayIntentions)</h3>${freqGroups(real)}` : "");
    }
  }
  if ($("ap-body")._html !== html) { $("ap-body").innerHTML = html; $("ap-body")._html = html; }
}
document.querySelectorAll(".ap-tabs .fc-tab").forEach((b) => b.addEventListener("click", () => {
  apTab = b.dataset.ap;
  localStorage.setItem(AP_TAB_KEY, apTab);
  if (airportSel) { renderAirport(); loadAirport(airportSel); }
}));
$("ap-close").addEventListener("click", closeAirport);
addOverlay(codesLayer, "Airport codes", true);
