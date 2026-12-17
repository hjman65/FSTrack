"use strict";

// ---------------------------------------------------------------- helpers
const $ = (id) => document.getElementById(id);

// The Android app without a PC: the page comes from the app itself, and /api is answered on
// the phone (fstrack/standalone.py). The app can't see request bodies, so they travel in a header.
const STANDALONE = !!window.FSTrackAndroid?.isStandalone?.();
if (STANDALONE) {
  document.documentElement.classList.add("standalone");
  const realFetch = window.fetch.bind(window);
  window.fetch = (url, opts = {}) => {
    if (opts.body != null && typeof url === "string" && url.startsWith("api/")) {
      const { body, ...rest } = opts;
      opts = { ...rest, headers: { ...(rest.headers || {}), "X-FSTrack-Body": encodeURIComponent(body) } };
    }
    return realFetch(url, opts);
  };
}
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const fmtInt = (n) => (n == null ? "—" : Math.round(n).toLocaleString());
const pad = (n) => String(n).padStart(2, "0");
// Asks in the page itself: the Android app's WebView doesn't show the browser's confirm() boxes.
function askConfirm(text, okLabel = "OK") {
  return new Promise((resolve) => {
    $("confirm-text").textContent = text;
    $("confirm-ok").textContent = okLabel;
    $("confirm-modal").classList.remove("hidden");
    const done = (answer) => {
      $("confirm-modal").classList.add("hidden");
      $("confirm-ok").onclick = $("confirm-cancel").onclick = $("confirm-modal").onclick = null;
      resolve(answer);
    };
    $("confirm-ok").onclick = () => done(true);
    $("confirm-cancel").onclick = () => done(false);
    $("confirm-modal").onclick = (e) => { if (e.target === $("confirm-modal")) done(false); };
  });
}
function fmtDur(sec) {
  if (sec == null || sec < 0) return "—";
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60);
  return `${h}:${pad(m)}`;
}
function fmtDate(ts) {
  if (!ts) return "—";
  const d = new Date(ts * 1000);
  return d.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" }) +
    " " + d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
}
function lrClass(vs) {
  if (vs == null) return "";
  const a = Math.abs(vs);
  return a < 240 ? "lr-good" : a < 600 ? "lr-ok" : "lr-hard";
}
const lrText = (vs) => (vs == null ? "—" : `${Math.round(vs)} fpm`);
// Peak load factor at touchdown: up to 1.3 G is smooth, 1.6 G and over is hard.
const gClass = (g) => (g == null ? "" : g < 1.3 ? "lr-good" : g < 1.6 ? "lr-ok" : "lr-hard");
const gText = (g) => (g == null ? "—" : `${Number(g).toFixed(2)} G`);
// Landing rate, with the touchdown G after it when there is one.
const landingHtml = (vs, g) => vs == null ? "—"
  : `<span class="${lrClass(vs)}">${lrText(vs)}</span>${g != null ? ` · <span class="${gClass(g)}">${gText(g)}</span>` : ""}`;
const PHASE_LABEL = { idle: "No flight", taxi_out: "Taxi out", airborne: "Airborne", landed: "Landed" };

// -------------------------------------------------------------------- map
// Thin lines show between map tiles when they don't fall on whole pixels of the screen: with the browser
// zoomed to, say, 110%, or on a map at an in-between zoom level. There every tile is a pixel larger, over
// the edge of the next (and blended normally: Leaflet would add up the brightness where tiles overlap).
const unevenTiles = (m) => devicePixelRatio % 1 !== 0 || m.options.zoomSnap === 0;
function sizeTile(tile, size, uneven) {
  tile.style.width = `${size.x + uneven}px`;
  tile.style.height = `${size.y + uneven}px`;
  tile.style.mixBlendMode = uneven ? "normal" : "";
}
const initTile = L.GridLayer.prototype._initTile, tiledBounds = L.GridLayer.prototype._getTiledPixelBounds;
L.GridLayer.include({
  // Zoomed out, a drag crosses half the world in no time: the tiles just off either side are loaded already.
  _getTiledPixelBounds(center) {
    const b = tiledBounds.call(this, center), more = this._map.options.worldCopyJump && this._tileZoom <= 5 ? 512 : 0;
    return L.bounds(b.min.subtract([more, 0]), b.max.add([more, 0]));
  },
  _initTile(tile) {
    initTile.call(this, tile);
    sizeTile(tile, this.getTileSize(), unevenTiles(this._map) ? 1 : 0);
  },
  // Renames every tile to the one `worlds` worlds further east, which looks the same, and moves it there.
  _shiftWorld(worlds) {
    const tiles = this._tiles, size = this.getTileSize();
    this._tiles = {};
    for (const t of Object.values(tiles)) {
      t.coords.x += Math.round((worlds * this._map.getPixelWorldBounds(t.coords.z).getSize().x) / size.x);
      this._tiles[this._tileCoordsToKey(t.coords)] = t;
      const level = this._levels[t.coords.z];
      if (level) L.DomUtil.setPosition(t.el, t.coords.scaleBy(size).subtract(level.origin));
    }
  },
});
// Dragged past the date line, the map jumps a whole world back. Leaflet then loads all the tiles again,
// and the map went dark while they faded in: take them along instead.
const carryTiles = (m, worlds) => m.eachLayer((l) => { if (l instanceof L.GridLayer && l._level) l._shiftWorld(worlds); });
const preDragWrap = L.Map.Drag.prototype._onPreDragWrap;
L.Map.Drag.prototype._onPreDragWrap = function () {
  preDragWrap.call(this);
  const worlds = Math.round((L.DomUtil.getPosition(this._map._mapPane).x - this._draggable._newPos.x) / this._worldWidth);
  if (!worlds) return;
  carryTiles(this._map, worlds);
  this._map.once("move", () => this._map.fire("moveend"));  // aircraft and lines are drawn again there, not only once you let go
};
let tilesRatio = devicePixelRatio;
addEventListener("resize", () => {  // the browser's zoom was changed
  if (devicePixelRatio === tilesRatio) return;
  tilesRatio = devicePixelRatio;
  map.eachLayer((l) => {
    if (l instanceof L.GridLayer) for (const t of Object.values(l._tiles || {})) sizeTile(t.el, l.getTileSize(), unevenTiles(map) ? 1 : 0);
  });
});

// No fade: new tiles would come up out of the dark.
const map = L.map("map", { zoomControl: false, worldCopyJump: true, fadeAnimation: false }).setView([30, -40], 3);
// Without a sim there's no aircraft to centre on: open where the map was left.
const VIEW_KEY = "fstrack.view";
if (STANDALONE) {
  try {
    const v = JSON.parse(localStorage.getItem(VIEW_KEY));
    if (v) map.setView([v.lat, v.lon], v.zoom);
  } catch { /* first run */ }
  map.on("moveend", () => {
    const c = map.getCenter();
    localStorage.setItem(VIEW_KEY, JSON.stringify({ lat: c.lat, lon: c.lng, zoom: map.getZoom() }));
  });
}
// Bottom right: zoom, then the follow button (the one in the page, moved into a map control).
const FollowControl = L.Control.extend({
  options: { position: "bottomright" },
  onAdd() { const el = $("follow"); L.DomEvent.disableClickPropagation(el); return el; },
});
new FollowControl().addTo(map);
L.control.zoom({ position: "bottomright" }).addTo(map);
// All base maps are free and need no API key. "Dark" is the standard OpenStreetMap map
// with a colour-inverting filter (see .tiles-dark in style.css).
const OSM_ATTR = '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors';
const baseLayers = {
  Dark: L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 19, className: "tiles-dark", attribution: OSM_ATTR,
  }),
  Streets: L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 19, attribution: OSM_ATTR }),
  Terrain: L.tileLayer("https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png", {
    maxZoom: 19, maxNativeZoom: 17, subdomains: "abc",
    attribution: `${OSM_ATTR}, SRTM | Style &copy; <a href="https://opentopomap.org">OpenTopoMap</a> (CC-BY-SA)`,
  }),
  Satellite: L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}", {
    maxZoom: 19, attribution: "Tiles &copy; Esri",
  }),
};
// The satellite pictures come with country and state borders and place names drawn over them.
const satelliteBorders = () => L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}", {
  maxZoom: 19, zIndex: 2, className: "sat-borders",
});
const mapBorders = satelliteBorders();
baseLayers.Satellite.on("add", () => mapBorders.addTo(map)).on("remove", () => mapBorders.remove());
const savedBase = localStorage.getItem("fstrack.base");
(baseLayers[savedBase] || baseLayers.Dark).addTo(map);
// Leaflet's layers control, always open, lives in the popover under the Layers button.
const layersControl = L.control.layers(baseLayers, null, { collapsed: false, autoZIndex: false }).addTo(map);
$("layers-pop").appendChild(layersControl.getContainer());
function showLayers(on) {
  $("layers-pop").classList.toggle("hidden", !on);
  $("layers-btn").setAttribute("aria-expanded", String(on));
}
$("layers-btn").addEventListener("click", () => showLayers($("layers-pop").classList.contains("hidden")));
map.on("click dragstart", () => showLayers(false));
map.on("baselayerchange", (e) => localStorage.setItem("fstrack.base", e.name));

// Overlays remember whether they were switched on.
const OVERLAYS_KEY = "fstrack.overlays";
const overlayState = JSON.parse(localStorage.getItem(OVERLAYS_KEY) || "{}");
function addOverlay(layer, name, defaultOn) {
  layersControl.addOverlay(layer, name);
  if (overlayState[name] ?? defaultOn) layer.addTo(map);
}
// Run fn at most every `ms` after the map moves. (Not a debounce: follow mode pans the map
// several times a second, and a debounce would never fire during a flight.)
function onMapMoved(fn, ms) {
  let pending = false;
  map.on("moveend zoomend", () => {
    if (pending) return;
    pending = true;
    setTimeout(() => { pending = false; fn(); }, ms);
  });
}

map.on("overlayadd overlayremove", (e) => {
  if (!e.name) return;  // restored from a previous session, not a user click
  overlayState[e.name] = e.type === "overlayadd";
  localStorage.setItem(OVERLAYS_KEY, JSON.stringify(overlayState));
});

// Points are [lat, lon, altitude ft, on ground]. An unknown altitude (paths recorded before
// altitude was) takes the nearest known one, or cruise if none is known.
function fillAlt(pts) {
  let known = null;
  for (const p of pts) if (p[2] != null) { known = p[2]; break; }
  for (const p of pts) { if (p[2] == null) p[2] = p[3] ? 0 : known ?? 38000; else known = p[2]; }
  return pts;
}

// Flight paths are all coloured as the logbook colours a flight: light blue at the lowest point
// through to orange at the highest. A line is drawn as runs of one colour (one of LOG_STEPS steps),
// each run sharing its end point with the next so it stays joined.
const LOG_STEPS = 40;
const logColor = (frac) => `hsl(${Math.round(200 - frac * 160)}, 90%, 60%)`;

// The colour scale of one line in flight: its lowest and highest points aren't all known yet, so
// it widens as the line takes in new ones (take), up to a cruise altitude when one is known.
// Rounded (100 ft at the bottom, 1,000 ft at the top) so a climb doesn't redo the line on every
// point. take() and setCruise() return true when the colours change: the line is then drawn again.
function logScale() {
  return {
    floor: 0, top: 0, lo: Infinity, hi: -Infinity, cruise: 0,
    key(alt) {
      const frac = ((alt ?? this.floor) - this.floor) / Math.max(1, this.top - this.floor);
      return Math.round(Math.max(0, Math.min(1, frac)) * LOG_STEPS);
    },
    color: (key) => logColor(key / LOG_STEPS),
    reset() { this.lo = Infinity; this.hi = -Infinity; },
    take(pts) {
      for (const p of pts) if (p[2] != null) { if (p[2] < this.lo) this.lo = p[2]; if (p[2] > this.hi) this.hi = p[2]; }
      return this._fit();
    },
    setCruise(ft) { this.cruise = ft || 0; return this._fit(); },
    _fit() {
      if (this.lo === Infinity) return false;
      const floor = Math.floor(this.lo / 100) * 100;
      const top = Math.max(Math.ceil(this.hi / 1000) * 1000, this.cruise, floor);
      if (floor === this.floor && top === this.top) return false;
      this.floor = floor;
      this.top = top;
      return true;
    },
  };
}

// A line coloured by altitude. `scale` (a logScale) turns a point's altitude into a colour step
// (key) and a step into a colour.
class AltLine {
  constructor(parent, style, scale) {
    this.parent = parent; this.style = style; this.scale = scale; this.lines = []; this.keys = []; this.n = 0;
  }
  _line(i, key) {
    if (!this.lines[i]) this.lines[i] = L.polyline([], { ...this.style, color: this.scale.color(key) });
    else if (this.keys[i] !== key) this.lines[i].setStyle({ color: this.scale.color(key) });
    this.keys[i] = key;
    if (!this.parent.hasLayer(this.lines[i])) this.parent.addLayer(this.lines[i]);
    return this.lines[i];
  }
  // Replace the whole line.
  set(pts) {
    fillAlt(pts);
    const runs = [];
    for (let i = 0; i < pts.length - 1; i++) {
      const key = this.scale.key(pts[i][2], pts[i][3]);
      const run = runs[runs.length - 1];
      if (run && run.key === key) run.pts.push([pts[i + 1][0], pts[i + 1][1]]);
      else runs.push({ key, pts: [[pts[i][0], pts[i][1]], [pts[i + 1][0], pts[i + 1][1]]] });
    }
    runs.forEach((r, i) => this._line(i, r.key).setLatLngs(r.pts));
    for (let i = runs.length; i < this.n; i++) this.parent.removeLayer(this.lines[i]);
    this.n = runs.length;
    this.last = pts.length ? pts[pts.length - 1] : null;
  }
  // A last stretch from the line's end to where the aircraft is drawn now, moved every frame so
  // the line stays attached to it (points are only added to the line itself every few metres).
  head(ll) {
    if (!ll || !this.last) { if (this._head) this.parent.removeLayer(this._head); return; }
    const color = this.scale.color(this.scale.key(this.last[2], this.last[3]));
    if (!this._head) this._head = L.polyline([], { ...this.style, color });
    else if (this._headColor !== color) this._head.setStyle({ color });
    this._headColor = color;
    this._head.setLatLngs([[this.last[0], this.last[1]], ll]);
    if (!this.parent.hasLayer(this._head)) this.parent.addLayer(this._head);
  }
  // Add a point at the end: cheap, for a line that grows a point at a time.
  add(p) {
    fillAlt([p]);
    const prev = this.last;
    this.last = p;
    if (!prev) return;
    const key = this.scale.key(prev[2], prev[3]);
    if (this.n && this.keys[this.n - 1] === key) this.lines[this.n - 1].addLatLng([p[0], p[1]]);
    else this._line(this.n++, key).setLatLngs([[prev[0], prev[1]], [p[0], p[1]]]);
  }
}

// Your aircraft: white with a blue halo and a size up, so it stands out from traffic (all white,
// sim and VATSIM alike) and from the blue route and trail. Its own pane keeps it on top of
// everything on the map, traffic included.
map.createPane("ownship").style.zIndex = 690;
const PLANE_SVG = `<svg class="plane" viewBox="0 0 24 24" width="40" height="40"><path fill="#ffffff" stroke="#0369a1" stroke-width="1"
  stroke-linejoin="round" d="M21 16v-2l-8-5V3.5a1.5 1.5 0 0 0-3 0V9l-8 5v2l8-2.5V19l-2 1.5V22l3.5-1 3.5 1v-1.5L13 19v-5.5z"/></svg>`;
const planeIcon = L.divIcon({ className: "", html: PLANE_SVG, iconSize: [40, 40], iconAnchor: [20, 20] });
let planeMarker = null;
// Your line's colours go up to your plan's cruise altitude (when the plan starts where you
// departed) or the highest you've been, whichever is higher.
const trailScale = logScale();
const trail = new AltLine(map, { weight: 3, opacity: 1, interactive: false }, trailScale);
let trailPts = [];  // [lat, lon, alt_ft, on ground, t]; longitudes kept continuous over the date line
let ownShift = 0;  // 360° multiple the plane and its line are drawn shifted by, to sit near the view
let trailFix = null;  // the last position from the sim: { lat, lon, t, gs }
let trailGap = false;  // the sim has been away (or in its menus) since then
let trailFlightId = null;
let trailLoads = 0;  // counts track requests, so only the newest one is used
let trailLanded = false;  // the line includes a landing: the next departure starts a new one
let follow = true;
let firstFix = true;

// ------------------------------------------------------------------ views
// Pages (dashboard, live flight, logbook, settings) cover the map; the map views (live map,
// flight plan, a logbook flight) show it, with the sidebar folded away behind a handle.
const VIEWS = ["dashboard", "live", "map", "atc", "plan", "logbook", "hangar", "logflight", "settings"];
const MAP_VIEWS = new Set(["map", "plan", "logflight"]);
const PAGE_KEY = "fstrack.page";
let view = null;
const logLayer = L.layerGroup().addTo(map);
map.createPane("loglanding").style.zIndex = 685;
map.getPane("loglanding").style.pointerEvents = "none";
let flightFrom = "logbook";  // the page a logbook flight was opened from: its back link goes there
document.querySelectorAll(".tab").forEach((b) => b.addEventListener("click", () => {
  if (b.dataset.view === "hangar") hangarSel = null;  // the tab opens the whole hangar
  setView(b.dataset.view);
}));
document.addEventListener("click", (e) => {
  const go = e.target instanceof Element ? e.target.closest("[data-goto]") : null;
  if (go) setView(go.dataset.goto);
});
// On the map views the menu is a strip of icons; the handle beside it opens it to show the names,
// and the cards and panels on the map move over to make room. It stays as you left it.
const NAV_KEY = "fstrack.navOpen";
const navWidth = () => (document.body.classList.contains("nav-open") ? 236 : 64);
function setNav(open) {
  document.body.classList.toggle("nav-open", open);
  localStorage.setItem(NAV_KEY, open ? "1" : "");
  $("nav-handle").setAttribute("aria-expanded", String(open));
  $("nav-handle").setAttribute("aria-label", open ? "Close menu" : "Open menu");
}
$("nav-handle").addEventListener("click", () => setNav(!document.body.classList.contains("nav-open")));
setNav(localStorage.getItem(NAV_KEY) === "1");
document.querySelectorAll("#sidebar .tab").forEach((b) => { b.title = (b.querySelector(".long") || b.querySelector("span")).textContent; });
function setView(v) {
  view = v;
  document.body.dataset.view = v;  // lets the phone layout hide map buttons behind panels
  document.body.classList.toggle("mapview", MAP_VIEWS.has(v));
  if (MAP_VIEWS.has(v)) $(v === "map" ? "livecards" : "sidecards").append($("airportcard"));
  const tab = v === "logflight" ? flightFrom : v;
  document.querySelectorAll(".tab").forEach((b) => b.classList.toggle("active", b.dataset.view === tab));
  for (const id of VIEWS) $(`v-${id}`).classList.toggle("hidden", v !== id);
  if (v !== "map") closeTrafficCard();  // its card is on the live map
  if (v !== "logflight") { logLayer.clearLayers(); selected = null; setMini($("detail"), false); }
  // The loaded plan's route shows everywhere except a logbook flight, which draws its own plan.
  if (v === "logflight") map.removeLayer(planLayer); else planLayer.addTo(map);
  // Nor the live flight's landing rate, which could be taken for that flight's.
  map.getPane("landing").classList.toggle("hide-live", v === "logflight");
  if (v === "logbook" || v === "dashboard" || v === "hangar") loadLogbook();
  if (v === "dashboard" || v === "live") renderPages(true);
  if (v === "plan") renderPlanView(true);
  if (v === "settings") { loadSettings(); loadPhone(); }
  if (v === "atc") { renderSI(); $("si-comms").scrollTop = $("si-comms").scrollHeight; }
  if (v === "atc" || v === "map") pollSI();
  if (v !== "logflight") localStorage.setItem(PAGE_KEY, v);
}

// The cards over the map can be minimized to one line. They stay that way until they're opened up
// again (or closed), also when another aircraft or airport is picked meanwhile. Your own flight card
// is always there, so it's remembered for the next time FSTrack starts too.
const FC_MINI_KEY = "fstrack.cardMini";
function setMini(card, on) {
  card.classList.toggle("mini", on);
  if (card.id === "flightcard") localStorage.setItem(FC_MINI_KEY, on ? "1" : "");
  const b = card.querySelector(".minbtn");
  if (!b) return;  // the logbook flight's panel, before one has been opened
  b.title = on ? "Show" : "Minimize";
  b.setAttribute("aria-label", b.title);
  b.setAttribute("aria-expanded", String(!on));
}
document.addEventListener("click", (e) => {
  const b = e.target.closest(".minbtn");
  if (b) { const card = b.closest(".card"); setMini(card, !card.classList.contains("mini")); return; }
  // Minimized, the whole line opens it.
  const line = e.target.closest(".mini .fc-top, .mini .panel-title");
  if (line && !e.target.closest("button")) setMini(line.closest(".card"), false);
});
setMini($("flightcard"), localStorage.getItem(FC_MINI_KEY) === "1");

// The flight card's tabs (flight details, instruments): the one last picked stays picked.
const FC_TAB_KEY = "fstrack.cardTab";
function showCardTab(pane) {
  document.querySelectorAll("#flightcard .fc-tab").forEach((b) => b.classList.toggle("active", b.dataset.pane === pane));
  $("fc-pane-flight").classList.toggle("hidden", pane !== "flight");
  $("fc-pane-inst").classList.toggle("hidden", pane !== "inst");
  localStorage.setItem(FC_TAB_KEY, pane);
}
document.querySelectorAll("#flightcard .fc-tab").forEach((b) => b.addEventListener("click", () => showCardTab(b.dataset.pane)));
showCardTab(localStorage.getItem(FC_TAB_KEY) === "inst" ? "inst" : "flight");

$("follow").addEventListener("click", () => {
  follow = !follow;
  $("follow").classList.toggle("on", follow);
  if (follow && planeMarker) map.panTo(planeMarker.getLatLng());
});
map.on("dragstart", () => { if (view === "map" && follow) { follow = false; $("follow").classList.remove("on"); } });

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
let zooming = false;
map.on("zoomstart", () => { zooming = true; });
map.on("zoomend", () => { zooming = false; });
const turnTo = (a, b) => ((b - a + 540) % 360) - 180;  // shortest turn from heading a to b, degrees
function drawOwn(pos) {
  own.shown = pos;
  const ll = placeOwn(pos.lat, pos.lon);
  const svg = planeMarker.getElement()?.querySelector("svg");
  if (svg) svg.style.transform = `rotate(${pos.hdg}deg)`;
  if (view === "map" && follow && !zooming && !firstFix) {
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
    commitOwn(sample.pt);
    cancelAnimationFrame(own.raf); own.raf = 0;
    drawOwn(sample);
    return;
  }
  own.queue.push(sample);
  if (own.queue.length > 40) commitOwn(own.queue.shift().pt);  // far behind (a hidden tab): catch up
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

// ---------------------------------------------------------------- logbook
let selected = null;
let flightsCache = [];  // the logbook's flights, newest first
let hangarCache = [];  // your aircraft, flown or added: [{ aircraft, registration, name, flights }]
const flightStart = (f) => f.block_off || f.takeoff;
const flightEnd = (f) => f.block_on || f.landing;
const blockSecs = (f) => { const a = flightStart(f), b = flightEnd(f); return a && b ? Math.max(0, b - a) : 0; };
const minus = (s) => String(s).replace("-", "−");
const fpmText = (vs) => (vs == null ? "—" : `${minus(Math.round(vs))} fpm`);
// Smooth / Normal / Firm / Hard by how fast the aircraft was sinking at touchdown.
function ratingChip(f) {
  if (f.status === "active") return `<span class="rating live">Live</span>`;
  if (f.status === "incomplete") return `<span class="rating incomplete">Incomplete</span>`;
  if (f.landing_vs_fpm == null) return `<span class="muted">—</span>`;
  const [cls, text] = rateOf(f.landing_vs_fpm);
  return `<span class="rating ${cls === "normal" ? "" : cls}">${text}</span>`;
}
function shortDate(ts) {
  if (!ts) return "—";
  const d = new Date(ts * 1000), thisYear = d.getFullYear() === new Date().getFullYear();
  return d.toLocaleDateString(undefined, { day: "2-digit", month: "short", ...(thisYear ? {} : { year: "numeric" }) });
}
const hhmm = (sec) => `${Math.floor(sec / 3600)}:${pad(Math.floor((sec % 3600) / 60))}`;

const LB_KEY = "fstrack.logbookPeriod";
const lbPage = () => Math.max(12, Math.floor((innerHeight - 620) / 65));  // flights on a page: more on a tall window
const lb = { q: "", ac: "", sim: "", days: Number(localStorage.getItem(LB_KEY) ?? 0), page: 0 };

async function loadLogbook() {
  try {
    const [fl, hg] = await Promise.all([fetch("api/flights"), fetch("api/hangar").catch(() => null)]);
    flightsCache = await fl.json();
    if (hg?.ok) hangarCache = await hg.json();
  } catch { return; }
  renderLogbook();
  renderDashboard();
  renderHangar();
}

function fillSelect(el, values, label, current) {
  const html = `<option value="">${esc(label)}</option>` + values.map((v) => `<option value="${esc(v.value)}">${esc(v.text)}</option>`).join("");
  if (el.dataset.html !== html) { el.innerHTML = html; el.dataset.html = html; }
  el.value = values.some((v) => v.value === current) ? current : "";
}

function renderLogbook() {
  const all = flightsCache;
  const done = all.filter((f) => f.status !== "active");
  $("totals").textContent = `${done.length} flight${done.length === 1 ? "" : "s"} · ${(done.reduce((a, f) => a + blockSecs(f), 0) / 3600).toFixed(1)} hours`;

  const aircraft = [...new Set(all.map((f) => f.aircraft).filter(Boolean))].sort();
  fillSelect($("lb-ac"), aircraft.map((a) => ({ value: a, text: a })), "All aircraft", lb.ac);
  lb.ac = $("lb-ac").value;
  const sims = [...new Set(all.map((f) => f.sim).filter(Boolean))];
  fillSelect($("lb-sim"), sims.map((s) => ({ value: s, text: simName(s) })), "All simulators", lb.sim);
  lb.sim = $("lb-sim").value;
  document.querySelectorAll("#lb-period button").forEach((b) => b.setAttribute("aria-pressed", String(Number(b.dataset.days) === lb.days)));

  const q = lb.q.trim().toLowerCase();
  const matches = (f) => (!lb.ac || f.aircraft === lb.ac) && (!lb.sim || f.sim === lb.sim) && (!q ||
    [f.dep_ident, f.arr_ident, f.dep_name, f.arr_name, f.aircraft, f.callsign, f.registration].some((x) => x && String(x).toLowerCase().includes(q)));
  const since = lb.days ? Date.now() / 1000 - lb.days * 86400 : 0;
  const shown = all.filter((f) => matches(f) && (!since || (flightStart(f) || 0) >= since));

  // The period's figures
  const fin = shown.filter((f) => f.status !== "active");
  const rates = fin.map((f) => f.landing_vs_fpm).filter((v) => v != null);
  const period = lb.days ? `in the last ${lb.days === 365 ? "year" : `${lb.days} days`}` : "in total";
  $("lb-summary").innerHTML = `<span>Showing <b>${shown.length} flight${shown.length === 1 ? "" : "s"}</b> ${period}</span>
    <span>Block <span class="mono">${hhmm(fin.reduce((a, f) => a + blockSecs(f), 0))}</span></span>
    <span>Distance <span class="mono">${fmtInt(fin.reduce((a, f) => a + (f.distance_nm || 0), 0))} nm</span></span>
    ${rates.length ? `<span>Avg touchdown <span class="mono">${fpmText(rates.reduce((a, v) => a + v, 0) / rates.length)}</span></span>` : ""}`;

  // Hours by month, the last 6 (the filters apply, the period doesn't)
  const now = new Date();
  const months = Array.from({ length: 6 }, (_, i) => new Date(now.getFullYear(), now.getMonth() - 5 + i, 1));
  const hours = months.map((m, i) => {
    const end = i < 5 ? months[i + 1] : new Date(now.getFullYear(), now.getMonth() + 1, 1);
    return all.filter((f) => matches(f) && f.status !== "active" && flightStart(f) * 1000 >= m && flightStart(f) * 1000 < end)
      .reduce((a, f) => a + blockSecs(f), 0) / 3600;
  });
  const top = Math.max(...hours, 0.1);
  $("lb-months").innerHTML = months.map((m, i) => `<div class="${i === 5 ? "cur" : ""}">
    <span class="v">${hours[i] >= 10 ? Math.round(hours[i]) : hours[i].toFixed(1)}</span>
    <i style="height:${Math.round((hours[i] / top) * 100)}%"></i>
    <span class="m">${m.toLocaleDateString(undefined, { month: "short" })}</span></div>`).join("");

  // Most flown aircraft in the period
  const byType = new Map();
  for (const f of fin) if (f.aircraft) byType.set(f.aircraft, (byType.get(f.aircraft) || 0) + blockSecs(f) / 3600);
  const most = [...byType].sort((a, b) => b[1] - a[1]).slice(0, 4);
  $("lb-most").innerHTML = most.length ? most.map(([name, h]) => `<div>
      <div class="row between"><span>${esc(name)}</span><span>${h.toFixed(1)} h</span></div>
      <div class="bar"><i style="width:${Math.max(2, (h / most[0][1]) * 100)}%"></i></div></div>`).join("")
    : `<p class="none">No flights in this period.</p>`;

  // The table, a page at a time
  const perPage = lbPage(), pages = Math.max(1, Math.ceil(shown.length / perPage));
  lb.page = Math.min(lb.page, pages - 1);
  const rows = shown.slice(lb.page * perPage, (lb.page + 1) * perPage);
  $("flights").innerHTML = rows.length ? rows.map(flightRow).join("")
    : `<tr class="empty-row"><td colspan="8">${all.length
      ? "No flights match. Try another period or clear the search."
      : "No flights yet. Taxi out in your sim and FSTrack will start logging automatically."}</td></tr>`;
  $("lb-range").textContent = shown.length ? `${lb.page * perPage + 1}–${lb.page * perPage + rows.length} of ${shown.length}` : "";
  $("lb-prev").disabled = lb.page === 0;
  $("lb-next").disabled = lb.page >= pages - 1;
}

function flightRow(f) {
  const block = blockSecs(f);
  return `<tr data-id="${f.id}">
    <td class="dim">${shortDate(flightStart(f))}</td>
    <td class="route">${esc(f.dep_ident || "????")} → ${esc(f.arr_ident || "????")}${f.callsign ? `<small>${esc(f.callsign)}</small>` : ""}</td>
    <td class="actd">${esc(f.aircraft || "Unknown")}${f.registration ? `<small>${esc(f.registration)}</small>` : ""}</td>
    <td class="dim">${esc(simName(f.sim))}</td>
    <td class="num ${block ? "" : "dim"}">${block ? fmtDur(block) : "—"}</td>
    <td class="num">${fmtInt(f.distance_nm)} nm</td>
    <td class="num ${lrClass(f.landing_vs_fpm)}" ${f.landing_g != null ? `title="${gText(f.landing_g)}"` : ""}>${fpmText(f.landing_vs_fpm)}</td>
    <td>${ratingChip(f)}</td>
  </tr>`;
}
const simName = (s) => ({ msfs: "MSFS", xplane: "X-Plane", demo: "Demo" })[s] || s;

$("flights").addEventListener("click", (e) => {
  const tr = e.target.closest("tr[data-id]");
  if (tr) showFlight(+tr.dataset.id);
});
$("lb-q").addEventListener("input", (e) => { lb.q = e.target.value; lb.page = 0; renderLogbook(); });
$("lb-ac").addEventListener("change", (e) => { lb.ac = e.target.value; lb.page = 0; renderLogbook(); });
$("lb-sim").addEventListener("change", (e) => { lb.sim = e.target.value; lb.page = 0; renderLogbook(); });
$("lb-period").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-days]");
  if (!b) return;
  lb.days = Number(b.dataset.days);
  lb.page = 0;
  localStorage.setItem(LB_KEY, String(lb.days));
  renderLogbook();
});
$("lb-prev").addEventListener("click", () => { lb.page = Math.max(0, lb.page - 1); renderLogbook(); });
$("lb-next").addEventListener("click", () => { lb.page += 1; renderLogbook(); });

// A logbook flight on the map, with its details in the panel on the left.
async function showFlight(id) {
  let f;
  try { f = await (await fetch(`api/flights/${id}`)).json(); } catch { showToast("Couldn't load that flight"); return; }
  if (view !== "logflight") flightFrom = view === "hangar" || view === "dashboard" ? view : "logbook";
  setView("logflight");
  selected = id;
  logEnds = [f.dep_ident, f.arr_ident];
  drawAirportCodes();
  const start = flightStart(f), end = flightEnd(f);
  const d = $("detail");
  d.innerHTML = `
    <div class="panel-title">
      <button class="linkbtn back" id="close-detail" type="button">← ${{ hangar: "Hangar", dashboard: "Dashboard" }[flightFrom] || "Logbook"}</button>
      <span class="mini-sum"><b>${esc(f.dep_ident || "????")} → ${esc(f.arr_ident || "????")}</b>${start ? new Date(start * 1000).toLocaleDateString([], { year: "numeric", month: "short", day: "numeric" }) : ""}</span>
      <button class="iconbtn minbtn" type="button" title="Minimize" aria-label="Minimize" aria-expanded="true">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 12h12"/><path class="plus" d="M12 6v12"/></svg></button>
    </div>
    <div class="d-head"><div>
      <h3>${esc(f.dep_ident || "????")} → ${esc(f.arr_ident || "????")}</h3>
      <div class="names">${esc(f.dep_name || "Unknown departure")} → ${esc(f.arr_name || "Unknown arrival")}</div>
      <div class="muted small">${fmtDate(start)} · ${f.callsign ? esc(f.callsign) + " · " : ""}${esc(f.aircraft || "unknown aircraft")}${f.registration ? ` · ${esc(f.registration)}` : ""} · ${esc(simName(f.sim))}</div>
    </div>${ratingChip(f)}</div>
    ${f.registration ? photoBox(f.registration, acInfo(f.aircraft).kind, "detail-photo") : ""}
    ${f.plan ? planVsActual(f, f.plan) : ""}
    <dl>
      <div><dt>Block time</dt><dd>${start && end ? fmtDur(end - start) : "—"}</dd></div>
      <div><dt>Air time</dt><dd>${f.takeoff && f.landing ? fmtDur(f.landing - f.takeoff) : "—"}</dd></div>
      <div><dt>Distance</dt><dd>${fmtInt(f.distance_nm)} nm</dd></div>
      <div><dt>Max altitude</dt><dd>${f.max_alt_ft ? `${fmtInt(f.max_alt_ft)} ft` : "—"}</dd></div>
      <div><dt>Landing rate</dt><dd class="${lrClass(f.landing_vs_fpm)}">${fpmText(f.landing_vs_fpm)}</dd></div>
      <div><dt>Touchdown G</dt><dd class="${gClass(f.landing_g)}">${gText(f.landing_g)}</dd></div>
      <div><dt>Landings</dt><dd>${f.landings ?? 0}</dd></div>
    </dl>
    <dt>Altitude profile</dt>
    ${profileSvg(f.track)}
    ${f.notes ? `<p class="muted">${esc(f.notes)}</p>` : ""}
    <div class="actions">
      ${f.plan ? `<button class="btn" id="flight-ofp">View OFP</button>` : ""}
      <a class="btn" href="api/flights/${f.id}/geojson">Export GeoJSON</a>
      <button class="btn danger" id="del-flight">Delete</button>
    </div>`;
  fillPhotos(d);
  if (f.plan) $("flight-ofp").onclick = () => openOfp(`api/plans/${encodeURIComponent(f.plan.ofp_id)}/ofp`);
  $("close-detail").onclick = () => setView(flightFrom);
  $("del-flight").onclick = async () => {
    if (!await askConfirm("Delete this flight from the logbook?", "Delete")) return;
    const r = await fetch(`api/flights/${f.id}`, { method: "DELETE" });
    if (!r.ok) { showToast((await r.json().catch(() => ({}))).detail || "Delete failed"); return; }
    setView(flightFrom);
  };

  logLayer.clearLayers();
  if (f.plan) drawRoute(f.plan.fixes, logLayer, { labels: false });
  // Longitudes continuous from the start, so a flight over the date line carries on past 180°.
  let pts = unwrapFrom(f.track.map((p) => [p[1], p[2]]));
  // No line recorded (a flight imported from another tracker): the great circle between its
  // airports, faint and dashed, as that's not where it really went.
  if (pts.length < 2 && f.dep_lat != null && f.arr_lat != null) {
    pts = unwrapFrom(greatCircle([f.dep_lat, f.dep_lon], [f.arr_lat, f.arr_lon]));
    for (const sh of worldShifts(pts)) {
      const line = shiftPts(pts, sh);
      L.polyline(line, { color: "#B4C1CF", weight: 2, opacity: 0.7, dashArray: "6 6", interactive: false }).addTo(logLayer);
      L.circleMarker(line[0], { radius: 6, color: "#5BD69A", fillOpacity: 1 }).bindTooltip(esc(f.dep_ident)).addTo(logLayer);
      L.circleMarker(line[line.length - 1], { radius: 6, color: "#E5484D", fillOpacity: 1 }).bindTooltip(esc(f.arr_ident)).addTo(logLayer);
    }
  } else if (pts.length) {
    // Colour the line by altitude so climbs and descents stand out.
    const maxAlt = Math.max(1, ...f.track.map((p) => p[3]));
    const minAlt = Math.min(...f.track.map((p) => p[3]));
    const spot = f.landing && f.landing_vs_fpm != null && touchdownAt(f.track.map((p, i) => [...pts[i], p[3], p[7], p[0]]), f.landing);
    for (const sh of worldShifts(pts)) {
      const line = shiftPts(pts, sh);
      for (let i = 1; i < f.track.length; i++) {
        const frac = (f.track[i][3] - minAlt) / Math.max(1, maxAlt - minAlt);
        L.polyline([line[i - 1], line[i]], { color: logColor(frac), weight: 3 }).addTo(logLayer);
      }
      L.circleMarker(line[0], { radius: 6, color: "#5BD69A", fillOpacity: 1 }).bindTooltip(esc(f.dep_ident || "Start")).addTo(logLayer);
      L.circleMarker(line[line.length - 1], { radius: 6, color: "#E5484D", fillOpacity: 1 }).bindTooltip(esc(f.arr_ident || "End")).addTo(logLayer);
      if (spot) L.marker([spot[0], spot[1] + sh], { icon: landingIcon(f.landing_vs_fpm, f.landing_g), interactive: false, pane: "loglanding" }).addTo(logLayer);
    }
  }
  if (pts.length) {
    fitBeside(L.latLngBounds(pts), d.offsetHeight);
  }
}
// Zoom to something, keeping it clear of the open panel: beside it on a computer, above it on a
// phone, where the panel takes up `panelHeight` at the bottom.
function fitBeside(bounds, panelHeight) {
  const narrow = matchMedia("(max-width: 760px)").matches;
  map.fitBounds(bounds, narrow
    ? { paddingTopLeft: [24, 24], paddingBottomRight: [24, Math.min(panelHeight, map.getSize().y * 0.6) + 24] }
    : { paddingTopLeft: [navWidth() + 520, 48], paddingBottomRight: [90, 48] });
}

function profileSvg(track) {
  if (track.length < 2) return `<p class="muted">Not enough track data.</p>`;
  const W = 320, H = 90, t0 = track[0][0], t1 = track[track.length - 1][0];
  const maxAlt = Math.max(...track.map((p) => p[3])), minAlt = Math.min(0, ...track.map((p) => p[3]));
  const x = (t) => ((t - t0) / Math.max(1, t1 - t0)) * W;
  const y = (a) => H - 4 - ((a - minAlt) / Math.max(1, maxAlt - minAlt)) * (H - 14);
  const line = track.map((p) => `${x(p[0]).toFixed(1)},${y(p[3]).toFixed(1)}`).join(" ");
  return `<svg class="profile" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">
    <polygon points="0,${H} ${line} ${W},${H}" style="fill: var(--accent-soft)"/>
    <polyline points="${line}" fill="none" style="stroke: var(--accent)" stroke-width="1.5" vector-effect="non-scaling-stroke"/>
    <text x="4" y="12" fill="#8FA0B3" font-size="10">${fmtInt(maxAlt)} ft</text></svg>`;
}

// ---------------------------------------------------------- aircraft photos
// Photos of real aircraft by registration, from Planespotters.net's public photo API. Asked for by
// this page (not the FSTrack server) and shown straight from Planespotters, always with the
// photographer's name and a link to the photo's page there.
const PHOTO_API = "https://api.planespotters.net/pub/photos/reg/";
const photoKnown = new Map();  // registration -> { src, link, by } or null (no photo)
const photoAsks = new Map();  // registration -> Promise of the same
const normReg = (r) => (r || "").trim().toUpperCase();
const validReg = (r) => /^[A-Z0-9][A-Z0-9-]{1,9}$/.test(r);

function aircraftPhoto(reg) {
  reg = normReg(reg);
  if (!validReg(reg)) return Promise.resolve(null);
  if (photoKnown.has(reg)) return Promise.resolve(photoKnown.get(reg));
  if (!photoAsks.has(reg)) {
    photoAsks.set(reg, fetch(PHOTO_API + encodeURIComponent(reg))
      .then((r) => {
        if (r.ok) return r.json();
        if (r.status === 404) return null;
        throw new Error(`HTTP ${r.status}`);  // blocked or down: not remembered, asked again next time
      })
      .then((d) => {
        const p = d?.photos?.[0];
        const photo = p && (p.thumbnail_large?.src || p.thumbnail?.src)
          ? { src: p.thumbnail_large?.src || p.thumbnail.src, link: p.link, by: p.photographer || "" } : null;
        photoKnown.set(reg, photo);
        return photo;
      })
      .catch(() => false)  // offline or refused: shown as unavailable, asked again next time
      .finally(() => photoAsks.delete(reg)));
  }
  return photoAsks.get(reg);
}

function photoInner(reg, photo, kind) {
  if (!photo) {
    const r = normReg(reg);
    const msg = !validReg(r) ? "No registration" : photo === false ? "Photo unavailable" : `No photo of ${esc(r)} yet`;
    return `<div class="ph-none">${acIcon(kind)}<span>${msg}</span></div>`;
  }
  const link = /^https:\/\//.test(photo.link || "") ? photo.link : "https://www.planespotters.net/";
  return `<img src="${esc(photo.src)}" alt="${esc(normReg(reg))}" loading="lazy" referrerpolicy="no-referrer">
    <a class="photo-credit" href="${esc(link)}" target="_blank" rel="noopener">© ${esc(photo.by || "Photographer")} · Planespotters.net</a>`;
}
// A photo box for `reg`: drawn at once when the photo is known, else filled in by fillPhotos().
function photoBox(reg, kind, cls = "") {
  reg = normReg(reg);
  const known = photoKnown.has(reg) || !validReg(reg);
  const empty = known && !photoKnown.get(reg);
  return `<div class="ac-photo ${cls}${known ? "" : " loading"}${empty ? " empty" : ""}" data-reg="${esc(reg)}" data-kind="${esc(kind || "")}">${
    known ? photoInner(reg, photoKnown.get(reg) ?? null, kind) : ""}</div>`;
}
function fillPhotos(root) {
  root.querySelectorAll(".ac-photo.loading").forEach((el) => {
    aircraftPhoto(el.dataset.reg).then((photo) => {
      if (!el.isConnected) return;
      el.classList.remove("loading");
      el.classList.toggle("empty", !photo);
      el.innerHTML = photoInner(el.dataset.reg, photo, el.dataset.kind || null);
    });
  });
}

// ------------------------------------------------------------------ hangar
// Every aircraft you've flown, from the logbook: the sims report an ICAO type code (B738) or, for
// some MSFS aircraft, the model's title. Known codes get their full name and kind.
const AC_KIND = { jet: "Airliner", rj: "Regional jet", bizjet: "Business jet", tprop: "Turboprop", piston: "Piston", twin: "Piston twin", heli: "Helicopter", mil: "Military" };
const AC_TYPES = {
  A318: ["Airbus A318", "jet"], A319: ["Airbus A319", "jet"], A320: ["Airbus A320", "jet"], A321: ["Airbus A321", "jet"],
  A19N: ["Airbus A319neo", "jet"], A20N: ["Airbus A320neo", "jet"], A21N: ["Airbus A321neo", "jet"],
  A306: ["Airbus A300-600", "jet"], A310: ["Airbus A310", "jet"], A332: ["Airbus A330-200", "jet"], A333: ["Airbus A330-300", "jet"],
  A339: ["Airbus A330-900neo", "jet"], A359: ["Airbus A350-900", "jet"], A35K: ["Airbus A350-1000", "jet"], A388: ["Airbus A380-800", "jet"],
  BCS1: ["Airbus A220-100", "jet"], BCS3: ["Airbus A220-300", "jet"],
  B736: ["Boeing 737-600", "jet"], B737: ["Boeing 737-700", "jet"], B738: ["Boeing 737-800", "jet"], B739: ["Boeing 737-900", "jet"],
  B37M: ["Boeing 737 MAX 7", "jet"], B38M: ["Boeing 737 MAX 8", "jet"], B39M: ["Boeing 737 MAX 9", "jet"], B3XM: ["Boeing 737 MAX 10", "jet"],
  B744: ["Boeing 747-400", "jet"], B748: ["Boeing 747-8", "jet"], B752: ["Boeing 757-200", "jet"], B753: ["Boeing 757-300", "jet"],
  B762: ["Boeing 767-200", "jet"], B763: ["Boeing 767-300", "jet"], B764: ["Boeing 767-400", "jet"],
  B772: ["Boeing 777-200", "jet"], B77L: ["Boeing 777-200LR", "jet"], B773: ["Boeing 777-300", "jet"], B77W: ["Boeing 777-300ER", "jet"],
  B778: ["Boeing 777-8", "jet"], B779: ["Boeing 777-9", "jet"], B788: ["Boeing 787-8", "jet"], B789: ["Boeing 787-9", "jet"], B78X: ["Boeing 787-10", "jet"],
  B712: ["Boeing 717-200", "jet"], MD11: ["McDonnell Douglas MD-11", "jet"], MD82: ["McDonnell Douglas MD-82", "jet"],
  MD83: ["McDonnell Douglas MD-83", "jet"], MD88: ["McDonnell Douglas MD-88", "jet"], DC10: ["McDonnell Douglas DC-10", "jet"],
  CONC: ["Concorde", "jet"], F100: ["Fokker 100", "jet"], F70: ["Fokker 70", "jet"], B461: ["BAe 146-100", "rj"], B462: ["BAe 146-200", "rj"],
  B463: ["BAe 146-300", "rj"], RJ85: ["Avro RJ85", "rj"], RJ1H: ["Avro RJ100", "rj"],
  CRJ2: ["Bombardier CRJ200", "rj"], CRJ5: ["Bombardier CRJ550", "rj"], CRJ7: ["Bombardier CRJ700", "rj"], CRJ9: ["Bombardier CRJ900", "rj"],
  CRJX: ["Bombardier CRJ1000", "rj"], E170: ["Embraer E170", "rj"], E175: ["Embraer E175", "rj"], E190: ["Embraer E190", "rj"],
  E195: ["Embraer E195", "rj"], E290: ["Embraer E190-E2", "rj"], E295: ["Embraer E195-E2", "rj"], E145: ["Embraer ERJ-145", "rj"],
  AT43: ["ATR 42-300", "tprop"], AT45: ["ATR 42-500", "tprop"], AT46: ["ATR 42-600", "tprop"], AT72: ["ATR 72", "tprop"], AT76: ["ATR 72-600", "tprop"],
  DH8A: ["Dash 8-100", "tprop"], DH8C: ["Dash 8-300", "tprop"], DH8D: ["Dash 8-400", "tprop"], SF34: ["Saab 340", "tprop"],
  DHC6: ["DHC-6 Twin Otter", "tprop"], DHC2: ["DHC-2 Beaver", "piston"], DHC3: ["DHC-3 Otter", "tprop"], C208: ["Cessna 208 Caravan", "tprop"],
  PC12: ["Pilatus PC-12", "tprop"], PC6T: ["Pilatus PC-6 Porter", "tprop"], KODI: ["Daher Kodiak 100", "tprop"],
  TBM7: ["Daher TBM 700", "tprop"], TBM8: ["Daher TBM 850", "tprop"], TBM9: ["Daher TBM 930", "tprop"],
  BE9L: ["Beechcraft King Air C90", "tprop"], BE20: ["Beechcraft King Air 200", "tprop"], B350: ["Beechcraft King Air 350", "tprop"],
  C25A: ["Cessna Citation CJ2", "bizjet"], C25B: ["Cessna Citation CJ3", "bizjet"], C25C: ["Cessna Citation CJ4", "bizjet"],
  C510: ["Cessna Citation Mustang", "bizjet"], C525: ["Cessna CitationJet", "bizjet"], C560: ["Cessna Citation V", "bizjet"],
  C680: ["Cessna Citation Sovereign", "bizjet"], C68A: ["Cessna Citation Latitude", "bizjet"], C700: ["Cessna Citation Longitude", "bizjet"],
  C750: ["Cessna Citation X", "bizjet"], SF50: ["Cirrus Vision Jet", "bizjet"], HDJT: ["HondaJet", "bizjet"], E50P: ["Embraer Phenom 100", "bizjet"],
  E55P: ["Embraer Phenom 300", "bizjet"], CL35: ["Challenger 350", "bizjet"], CL60: ["Challenger 650", "bizjet"],
  GLF4: ["Gulfstream G450", "bizjet"], GLF5: ["Gulfstream G550", "bizjet"], GLF6: ["Gulfstream G650", "bizjet"], GLEX: ["Global Express", "bizjet"],
  LJ35: ["Learjet 35", "bizjet"], LJ45: ["Learjet 45", "bizjet"], LJ75: ["Learjet 75", "bizjet"], PC24: ["Pilatus PC-24", "bizjet"],
  C150: ["Cessna 150", "piston"], C152: ["Cessna 152", "piston"], C172: ["Cessna 172 Skyhawk", "piston"], C182: ["Cessna 182 Skylane", "piston"],
  C206: ["Cessna 206", "piston"], C210: ["Cessna 210", "piston"], C310: ["Cessna 310", "twin"], C337: ["Cessna 337 Skymaster", "twin"],
  P28A: ["Piper PA-28 Cherokee", "piston"], P28B: ["Piper PA-28 Dakota", "piston"], P28R: ["Piper PA-28R Arrow", "piston"],
  PA18: ["Piper PA-18 Super Cub", "piston"], J3: ["Piper J-3 Cub", "piston"], PA44: ["Piper PA-44 Seminole", "twin"],
  PA34: ["Piper PA-34 Seneca", "twin"], P46T: ["Piper M600", "tprop"], PA46: ["Piper PA-46 Malibu", "piston"],
  SR20: ["Cirrus SR20", "piston"], SR22: ["Cirrus SR22", "piston"], S22T: ["Cirrus SR22T", "piston"],
  DA40: ["Diamond DA40", "piston"], DA42: ["Diamond DA42", "twin"], DA62: ["Diamond DA62", "twin"], DV20: ["Diamond DA20", "piston"],
  BE33: ["Beechcraft Bonanza F33", "piston"], BE35: ["Beechcraft Bonanza V35", "piston"], BE36: ["Beechcraft Bonanza G36", "piston"],
  BE58: ["Beechcraft Baron 58", "twin"], BE18: ["Beechcraft Model 18", "twin"], M20P: ["Mooney M20", "piston"], M20T: ["Mooney M20 Turbo", "piston"],
  XCUB: ["CubCrafters XCub", "piston"], NXCB: ["CubCrafters NX Cub", "piston"], VL3: ["JMB VL3", "piston"], ICON: ["Icon A5", "piston"],
  CAP1: ["CAP 10", "piston"], E300: ["Extra 300", "piston"], E330: ["Extra 330", "piston"], PTS2: ["Pitts S-2", "piston"],
  DC3: ["Douglas DC-3", "twin"], DC6: ["Douglas DC-6", "twin"], JU52: ["Junkers Ju 52", "twin"], SPIT: ["Supermarine Spitfire", "mil"],
  P51: ["P-51 Mustang", "mil"], C130: ["Lockheed C-130 Hercules", "mil"], C17: ["Boeing C-17 Globemaster", "mil"], A400: ["Airbus A400M", "mil"],
  F18: ["F/A-18 Hornet", "mil"], FA18: ["F/A-18 Hornet", "mil"], EUFI: ["Eurofighter Typhoon", "mil"],
  EC35: ["Airbus H135", "heli"], EC45: ["Airbus H145", "heli"], AS50: ["Airbus H125", "heli"], H160: ["Airbus H160", "heli"],
  B06: ["Bell 206 JetRanger", "heli"], B407: ["Bell 407", "heli"], B412: ["Bell 412", "heli"], R22: ["Robinson R22", "heli"],
  R44: ["Robinson R44", "heli"], R66: ["Robinson R66", "heli"], S76: ["Sikorsky S-76", "heli"], UH1: ["Bell UH-1 Huey", "heli"],
};
const AC_ICON = {
  plane: `<path d="M21 16v-2l-8-5V3.5a1.5 1.5 0 0 0-3 0V9l-8 5v2l8-2.5V19l-2 1.5V22l3.5-1 3.5 1v-1.5L13 19v-5.5z"/>`,
  small: `<path d="M11 3h2v5h8v2.2l-8 1.3V18l3 1.5V21h-8v-1.5l3-1.5v-6.5l-8-1.3V8h8z"/>`,
  heli: `<path d="M3 5h18v1.6H13v1.6c3 .4 5 2.4 5 5.3 0 2-1.2 3.3-3.2 3.3h-.8v1.5h4v1.6H6v-1.6h4v-1.5H9.2C7.2 16.8 6 15.5 6 13.5c0-2.9 2-4.9 5-5.3V6.6H3z"/>`,
};
const acIcon = (kind) => `<svg viewBox="0 0 24 24" aria-hidden="true" class="${["heli", "piston", "twin", "tprop"].includes(kind) ? "" : "tilt"}">${kind === "heli" ? AC_ICON.heli : ["piston", "twin", "tprop"].includes(kind) ? AC_ICON.small : AC_ICON.plane}</svg>`;

// What the logbook's aircraft name means: { code, name, kind } (kind null when unknown).
function acInfo(raw) {
  const s = (raw || "").trim();
  if (!s) return { code: "", name: "Unknown aircraft", kind: null };
  const known = AC_TYPES[s.toUpperCase()];
  if (known) return { code: s.toUpperCase(), name: known[0], kind: known[1] };
  return { code: /^[A-Z0-9]{2,4}$/i.test(s) ? s.toUpperCase() : "", name: s, kind: null };
}

// Smooth / Normal / Firm / Hard, by how fast the aircraft was sinking at touchdown.
const RATINGS = [["smooth", "Smooth", 150], ["normal", "Normal", 300], ["firm", "Firm", 600], ["hard", "Hard", Infinity]];
const rateOf = (vs) => RATINGS.find(([, , max]) => Math.abs(vs) < max);

// One aircraft's figures from its flights (newest first).
function acStats(flights) {
  const done = flights.filter((f) => f.status !== "active");
  const rates = done.map((f) => f.landing_vs_fpm).filter((v) => v != null);
  const quality = Object.fromEntries(RATINGS.map(([k]) => [k, 0]));
  for (const v of rates) quality[rateOf(v)[0]]++;
  return {
    flights: done.length,
    hours: done.reduce((a, f) => a + blockSecs(f), 0) / 3600,
    nm: done.reduce((a, f) => a + (f.distance_nm || 0), 0),
    avg: rates.length ? rates.reduce((a, v) => a + v, 0) / rates.length : null,
    best: rates.length ? rates.reduce((a, v) => (Math.abs(v) < Math.abs(a) ? v : a)) : null,
    quality, landings: rates.length,
    last: flights[0] || null,
    first: flights[flights.length - 1] || null,
    sims: [...new Set(flights.map((f) => simName(f.sim)).filter(Boolean))],
  };
}

const HG_SORT_KEY = "fstrack.hangarSort";
let hangarSort = localStorage.getItem(HG_SORT_KEY) || "hours";
let hangarSel = null;  // the aircraft open in the hangar (its logbook name), or null for all of them
let hangarCur = null;  // the aircraft in the sim when the hangar was last drawn

const currentAircraft = () => (lastSnapshot?.telemetry?.aircraft || "").trim();

function hangarGroups() {
  const groups = new Map();
  for (const f of flightsCache) {
    const key = (f.aircraft || "").trim();
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(f);
  }
  const cur = currentAircraft();
  if (cur && !groups.has(cur)) groups.set(cur, []);  // in the sim now, not flown yet
  for (const a of hangarCache) if (!groups.has(a.aircraft)) groups.set(a.aircraft, []);
  const curReg = normReg(lastSnapshot?.telemetry?.registration);
  return [...groups].map(([key, flights]) => {
    const own = hangarCache.filter((a) => a.aircraft === key);
    // The registrations flown, newest first, then those added; the one in the sim now comes first.
    const regs = [...new Set([...(key === cur && curReg ? [curReg] : []), ...flights.map((f) => normReg(f.registration)),
      ...own.map((a) => a.registration)].filter(Boolean))];
    return { key, info: acInfo(key), stats: acStats(flights), flights, regs, own };
  });
}

function qualityBar(q, total) {
  if (!total) return `<div class="ac-quality"></div>`;
  return `<div class="ac-quality" title="${RATINGS.map(([k, label]) => `${label} ${q[k]}`).join(" · ")}">${
    RATINGS.filter(([k]) => q[k]).map(([k]) => `<i class="${k}" style="flex:${q[k]}"></i>`).join("")}</div>`;
}

function renderHangar() {
  if (view !== "hangar") return;
  hangarCur = currentAircraft();
  const groups = hangarGroups();
  const sel = hangarSel != null && groups.find((g) => g.key === hangarSel);
  $("hangar-list").classList.toggle("hidden", !!sel);
  $("hangar-detail").classList.toggle("hidden", !sel);
  if (sel) { renderAircraft(sel); return; }

  const total = groups.reduce((a, g) => a + g.stats.hours, 0);
  $("hg-kicker").textContent = `${Math.max(groups.length, hangarCache.length)} aircraft · ${total.toFixed(1)} hours`;
  document.querySelectorAll("#hg-sort button").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.sort === hangarSort)));
  const by = {
    hours: (a, b) => b.stats.hours - a.stats.hours,
    recent: (a, b) => (flightStart(b.stats.last || {}) || 0) - (flightStart(a.stats.last || {}) || 0),
    name: (a, b) => a.info.name.localeCompare(b.info.name),
  }[hangarSort];
  groups.sort((a, b) => (b.key === hangarCur) - (a.key === hangarCur) || by(a, b));
  $("hg-grid").classList.toggle("solo", groups.length === 1);  // one aircraft gets the whole page
  $("hg-grid").innerHTML = groups.length ? groups.map(({ key, info, stats, regs, own }) => {
    const name = own.length === 1 ? own[0].name : own.length > 1 ? `${own.length} aircraft` : "";
    const now = key && key === hangarCur;
    const last = stats.last;
    return `<div class="ac-card${now ? " now" : ""}" role="button" tabindex="0" data-ac="${esc(key)}" aria-label="${esc(info.name)}">
      ${photoBox(regs[0], info.kind, "cover")}
      <div class="ac-body"><div class="ac-top"><span class="ac-icon">${acIcon(info.kind)}</span>
        <div class="ac-id">${info.code || regs[0] ? `<span class="ac-code">${esc([info.code, regs[0]].filter(Boolean).join(" · "))}</span>` : ""}<span class="ac-kind">${esc([AC_KIND[info.kind] || "Aircraft", name].filter(Boolean).join(" · "))}</span></div>
        ${now ? `<span class="rating live">In the sim</span>` : ""}</div>
      <h3 class="ac-name">${esc(info.name)}</h3>
      <dl class="ac-stats">
        <div><dt>Hours</dt><dd>${stats.hours.toFixed(1)}</dd></div>
        <div><dt>Flights</dt><dd>${stats.flights}</dd></div>
        <div><dt>Distance</dt><dd>${fmtInt(stats.nm)}<small> nm</small></dd></div>
        <div><dt>Landing</dt><dd class="${lrClass(stats.avg)}">${stats.avg != null ? minus(Math.round(stats.avg)) : "—"}</dd></div>
      </dl>
      ${qualityBar(stats.quality, stats.landings)}
      <div class="ac-foot"><span>${last ? `Last flown ${shortDate(flightStart(last))} · ${esc(last.dep_ident || "????")} → ${esc(last.arr_ident || "????")}` : "Not flown yet"}</span>
        <span>${esc(stats.sims.join(" · "))}</span></div></div>
    </div>`;
  }).join("") : `<div class="panel-card hg-empty"><h2>Your hangar is empty</h2>
      <p class="muted">Every aircraft you fly shows up here with its hours, flights and landings, as soon as FSTrack logs a flight in it. You can also add your aircraft yourself.</p></div>`;
  fillPhotos($("hg-grid"));
}

function renderAircraft({ key, info, stats, flights, regs, own }) {
  const done = flights.filter((f) => f.status !== "active");
  // Hours by month, the last 6
  const now = new Date();
  const months = Array.from({ length: 6 }, (_, i) => new Date(now.getFullYear(), now.getMonth() - 5 + i, 1));
  const hours = months.map((m, i) => {
    const end = i < 5 ? months[i + 1] : new Date(now.getFullYear(), now.getMonth() + 1, 1);
    return done.filter((f) => flightStart(f) * 1000 >= m && flightStart(f) * 1000 < end).reduce((a, f) => a + blockSecs(f), 0) / 3600;
  });
  const top = Math.max(...hours, 0.1);
  // Routes and airports
  const routes = new Map(), airports = new Map();
  for (const f of done) {
    const r = `${f.dep_ident || "????"} → ${f.arr_ident || "????"}`;
    const e = routes.get(r) || { n: 0, h: 0 };
    routes.set(r, { n: e.n + 1, h: e.h + blockSecs(f) / 3600 });
    for (const a of [f.dep_ident, f.arr_ident]) if (a) airports.set(a, (airports.get(a) || 0) + 1);
  }
  const topRoutes = [...routes].sort((a, b) => b[1].n - a[1].n || b[1].h - a[1].h).slice(0, 5);
  const topAirports = [...airports].sort((a, b) => b[1] - a[1]).slice(0, 12);
  const now_ = key && key === hangarCur;
  const recent = flights.slice(0, 10);
  const curReg = now_ ? normReg(lastSnapshot?.telemetry?.registration) : "";
  // Each aircraft of this type; flights logged without a registration are one of them.
  const tails = [...regs, ...(own.some((a) => !a.registration) ? [""] : [])].map((r) => {
    const fl = done.filter((f) => normReg(f.registration) === r);
    return { reg: r, entry: own.find((a) => a.registration === r), n: fl.length, h: fl.reduce((a, f) => a + blockSecs(f), 0) / 3600,
      last: flights.find((f) => normReg(f.registration) === r) };
  });

  $("hangar-detail").innerHTML = `
    <button class="linkbtn back" id="hg-back" type="button">← Hangar</button>
    <header class="page-head">
      <div class="ac-hero">
        <span class="ac-icon lg">${acIcon(info.kind)}</span>
        <div class="ph-text">
          <span class="ph-kicker">${[info.code, AC_KIND[info.kind], stats.sims.join(" · ")].filter(Boolean).map(esc).join(" · ")}</span>
          <h1>${esc(info.name)}</h1>
          <span class="ph-sub">${stats.first ? `First flown ${shortDate(flightStart(stats.first))} · last flown ${shortDate(flightStart(stats.last))}` : "Not flown yet"}${now_ ? ` · <span class="accent-text">in the sim now</span>` : ""}</span>
        </div>
      </div>
      <div class="row wrap">${own.length ? `<button class="btn lg" id="hg-edit" type="button">${own.length > 1 ? "Change type" : "Edit"}</button>` : ""}
        ${flights.length ? `<button class="btn lg" id="hg-logbook" type="button">Show in logbook</button>` : ""}</div>
    </header>
    ${regs.length ? photoBox(regs[0], info.kind, "hero") : ""}

    <section class="tiles">
      ${tile("Flight time", `${stats.hours.toFixed(1)}<small> h</small>`, stats.flights ? `${fmtMins((stats.hours * 60) / stats.flights)} per flight on average` : "")}
      ${tile("Flights", fmtInt(stats.flights), `${airports.size} airport${airports.size === 1 ? "" : "s"} visited`)}
      ${tile("Distance flown", `${fmtInt(stats.nm)}<small> nm</small>`, stats.nm ? `≈ ${(stats.nm / AROUND_EARTH_NM).toFixed(1)} × around the Earth` : "")}
      ${tile("Avg touchdown rate", stats.avg != null ? `${minus(Math.round(stats.avg))}<small> fpm</small>` : "—",
        stats.best != null ? `Best: ${fpmText(stats.best)}` : "No landings yet", stats.best != null ? "good" : "")}
    </section>

    <div class="cols">
      <section class="panel-card grow2">
        <div class="pc-head"><h2>Hours by month</h2><span class="muted small">Last 6 months</span></div>
        <div class="bars">${months.map((m, i) => `<div class="${i === 5 ? "cur" : ""}">
          <span class="v">${hours[i] >= 10 ? Math.round(hours[i]) : hours[i].toFixed(1)}</span>
          <i style="height:${Math.round((hours[i] / top) * 100)}%"></i>
          <span class="m">${m.toLocaleDateString(undefined, { month: "short" })}</span></div>`).join("")}</div>
      </section>
      <section class="panel-card grow1">
        <div class="pc-head"><h2>Landings</h2><span class="muted small">${stats.landings} rated</span></div>
        <div class="most">${RATINGS.map(([k, label]) => `<div>
          <div class="row between"><span><span class="rating ${k === "normal" ? "" : k}">${label}</span></span><span>${stats.quality[k]}</span></div>
          <div class="bar q-${k}"><i style="width:${stats.landings ? Math.max(stats.quality[k] ? 2 : 0, (stats.quality[k] / stats.landings) * 100) : 0}%"></i></div></div>`).join("")}</div>
      </section>
    </div>

    <div class="cols">
      <section class="panel-card grow1">
        <h2>Top routes</h2>
        <div class="kvlist plain">${topRoutes.length ? topRoutes.map(([r, e]) => `<div><span class="mono">${esc(r)}</span>
          <span>${e.n} × · ${e.h.toFixed(1)} h</span></div>`).join("") : `<p class="muted small">No completed flights yet.</p>`}</div>
      </section>
      <section class="panel-card grow1">
        <div class="pc-head"><h2>Airports</h2><span class="muted small">${airports.size} visited</span></div>
        <div class="apt-chips">${topAirports.length ? topAirports.map(([a, n]) => `<span class="apt-chip"><b>${esc(a)}</b>${n}</span>`).join("")
          : `<p class="muted small">None yet.</p>`}</div>
      </section>
    </div>

    ${tails.length ? `<section class="panel-card">
      <div class="pc-head"><h2>Your aircraft</h2><button class="linkbtn" id="hg-add-tail" type="button">Add another</button></div>
      <div class="tails">${tails.map((x) => `<div class="tail">
        ${photoBox(x.reg, info.kind, "thumb")}
        <div class="tail-text"><b class="${x.reg ? "mono" : ""}">${esc(x.reg || "No registration")}</b>${x.entry?.name ? `<span>${esc(x.entry.name)}</span>` : ""}${x.reg === curReg ? ` <span class="rating live">In the sim</span>` : ""}
          <span class="muted small">${x.n} flight${x.n === 1 ? "" : "s"} · ${x.h.toFixed(1)} h${x.last ? ` · last ${shortDate(flightStart(x.last))}` : ""}</span></div>
        ${x.entry ? `<div class="tail-acts"><button class="linkbtn" type="button" data-edit="${esc(x.reg)}" aria-label="Edit ${esc(x.reg || "the one with no registration")}">Edit</button>
          ${x.entry.flights ? "" : `<button class="linkbtn" type="button" data-remove="${esc(x.reg)}" aria-label="Remove ${esc(x.reg || "the one with no registration")}">Remove</button>`}</div>` : ""}
      </div>`).join("")}</div>
    </section>` : ""}

    ${recent.length ? `<section class="panel-card flush">
      <div class="pc-head table-head"><h2>Recent flights</h2>${flights.length > recent.length ? `<button class="linkbtn" id="hg-all" type="button">All ${flights.length} in the logbook</button>` : ""}</div>
      <div class="hscroll"><table class="ftable"><thead><tr><th>Date</th><th>Route</th><th>Aircraft</th><th>Simulator</th><th class="num">Block</th>
        <th class="num">Distance</th><th class="num">Touchdown</th><th>Landing</th></tr></thead>
        <tbody id="hg-flights">${recent.map(flightRow).join("")}</tbody></table></div>
    </section>` : ""}`;

  fillPhotos($("hangar-detail"));
  $("hg-back").onclick = () => { hangarSel = null; renderHangar(); $("v-hangar").scrollTop = 0; };
  const toLogbook = () => { lb.ac = key; lb.q = ""; lb.sim = ""; lb.days = 0; lb.page = 0; $("lb-q").value = ""; setView("logbook"); };
  if ($("hg-logbook")) $("hg-logbook").onclick = toLogbook;
  if ($("hg-all")) $("hg-all").onclick = toLogbook;
  if ($("hg-edit")) $("hg-edit").onclick = () => editAircraft(own.length > 1 ? { aircraft: key, all: own.length } : own[0]);
  if ($("hg-add-tail")) $("hg-add-tail").onclick = () => editAircraft(null, key);
  $("hangar-detail").querySelectorAll("[data-edit]").forEach((b) => (b.onclick = () => editAircraft(own.find((a) => a.registration === b.dataset.edit))));
  $("hangar-detail").querySelectorAll("[data-remove]").forEach((b) => (b.onclick = () => removeAircraft(own.find((a) => a.registration === b.dataset.remove))));
  $("hg-flights")?.addEventListener("click", (e) => {
    const tr = e.target.closest("tr[data-id]");
    if (tr) showFlight(+tr.dataset.id);
  });
}

// Adding an aircraft (a null; type fills in its type), changing one, or the type of all of one type ({ aircraft, all: how many }).
let acEditing = null;
const acTitle = (a) => [acInfo(a.aircraft).code || a.aircraft || "Unknown aircraft", a.registration].filter(Boolean).join(" · ");
// "Boeing 737-800" typed out is the type B738.
const typeCode = (s) => {
  const q = s.trim().toLowerCase();
  return Object.keys(AC_TYPES).find((k) => k.toLowerCase() === q || AC_TYPES[k][0].toLowerCase() === q) || s.trim();
};
function editAircraft(a, type = "") {
  acEditing = a;
  if (!$("aircraft-types").children.length) $("aircraft-types").innerHTML = Object.entries(AC_TYPES).map(([k, [n]]) => `<option value="${k}">${esc(n)}</option>`).join("");
  const all = a?.all;
  $("aircraft-title").textContent = all ? "Change type" : a ? "Edit aircraft" : "Add aircraft";
  $("aircraft-text").textContent = all ? `Changes all ${all} of your ${acInfo(a.aircraft).name} aircraft, and the flights logged in them. Their registrations stay the same.`
    : a?.flights ? `${fmtInt(a.flights)} flight${a.flights === 1 ? "" : "s"} in your logbook will change too.` : "";
  $("aircraft-text").classList.toggle("hidden", !$("aircraft-text").textContent);
  $("aircraft-type").value = a ? a.aircraft : type;
  $("aircraft-reg").value = a?.registration || "";
  $("aircraft-name").value = a?.name || "";
  for (const id of ["aircraft-reg-row", "aircraft-name-row"]) $(id).classList.toggle("hidden", !!all);
  $("aircraft-remember").checked = true;
  $("aircraft-remember-row").classList.toggle("hidden", !(a && a.aircraft && (all || a.flights)));
  $("aircraft-remember-text").textContent = a ? `Log later flights this way too, when the sim calls the aircraft ${acTitle(a)}` : "";
  $("aircraft-ok").textContent = a ? "Save" : "Add";
  $("aircraft-error").classList.add("hidden");
  showTypeName();
  $("aircraft-modal").classList.remove("hidden");
  $("aircraft-type").focus();
}
function showTypeName() {
  const code = typeCode($("aircraft-type").value), known = AC_TYPES[code];
  $("aircraft-type-name").textContent = known ? `${code} · ${known[0]}` : "The ICAO code (B738, A20N, C172) if you know it.";
}
$("aircraft-type").addEventListener("input", showTypeName);
const closeAircraft = () => $("aircraft-modal").classList.add("hidden");
$("aircraft-cancel").addEventListener("click", closeAircraft);
$("aircraft-modal").addEventListener("keydown", (e) => { if (e.key === "Escape") closeAircraft(); });
$("aircraft-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const a = acEditing, to = { aircraft: typeCode($("aircraft-type").value) };
  if (!a?.all) Object.assign(to, { registration: $("aircraft-reg").value, name: $("aircraft-name").value });
  const from = a && { aircraft: a.aircraft, ...(a.all ? {} : { registration: a.registration }) };
  const send = (merge) => fetch("api/hangar", { method: a ? "PUT" : "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify(a ? { from, to, remember: $("aircraft-remember").checked, merge } : to) }).catch(() => null);
  $("aircraft-ok").disabled = true;
  let r = await send(false), d = r ? await r.json().catch(() => ({})) : {};
  $("aircraft-ok").disabled = false;
  if (a && r?.status === 409) {
    if (!await askConfirm(`${d.detail} Put them together as one aircraft? Their flights can't be told apart again afterwards.`, "Put together")) return;
    r = await send(true);
    d = r ? await r.json().catch(() => ({})) : {};
  }
  if (!r?.ok) {
    $("aircraft-error").textContent = d.detail || "Couldn't save the aircraft";
    $("aircraft-error").classList.remove("hidden");
    return;
  }
  closeAircraft();
  showToast(a ? "Aircraft saved" : `${acTitle(d)} added to your hangar`);
  if (hangarSel != null || !a) hangarSel = d.aircraft;
  loadLogbook();
});
async function removeAircraft(a) {
  if (!a || !await askConfirm(`Remove ${acTitle(a)} from your hangar?`, "Remove")) return;
  const r = await fetch(`api/hangar?${new URLSearchParams({ aircraft: a.aircraft, registration: a.registration })}`, { method: "DELETE" }).catch(() => null);
  if (!r?.ok) { showToast((await r?.json().catch(() => null))?.detail || "Couldn't remove the aircraft"); return; }
  showToast("Aircraft removed");
  loadLogbook();
}
$("hg-add").addEventListener("click", () => editAircraft(null));

function openAircraftCard(e) {
  if (e.target.closest("a")) return;  // the photo credit opens Planespotters
  if (e.type === "keydown" && e.key !== "Enter" && e.key !== " ") return;
  const card = e.target.closest(".ac-card");
  if (!card) return;
  e.preventDefault();
  hangarSel = card.dataset.ac;
  renderHangar();
  $("v-hangar").scrollTop = 0;
}
$("hg-grid").addEventListener("click", openAircraftCard);
$("hg-grid").addEventListener("keydown", openAircraftCard);
$("hg-sort").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-sort]");
  if (!b) return;
  hangarSort = b.dataset.sort;
  localStorage.setItem(HG_SORT_KEY, hangarSort);
  renderHangar();
});

// ------------------------------------------------------------------ pages
// The dashboard and the live flight page: drawn from the live feed at most once a second, and
// only while one of them is showing.
const AROUND_EARTH_NM = 21600;
const STAGES = ["Preflight", "Taxi out", "Takeoff", "Climb", "Cruise", "Descent", "Landed"];
const zulu = (ts) => { if (!ts) return "—"; const d = new Date(ts * 1000); return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}Z`; };
const flText = (ft) => (ft >= 18000 ? `FL${Math.round(ft / 100)}` : `${fmtInt(ft)} ft`);
let pagesDrawnAt = 0;
let airStage = 3;  // the last climb / cruise / descent seen, kept through level-offs

function renderPages(now = false) {
  if (view === "hangar" && currentAircraft() !== hangarCur) renderHangar();  // a different aircraft loaded in the sim
  if (view !== "dashboard" && view !== "live") return;
  if (!now && Date.now() - pagesDrawnAt < 1000) return;
  pagesDrawnAt = Date.now();
  if (view === "dashboard") renderDashboard(); else renderLive();
}

// Where the flight is now, as one of STAGES.
function flightStage(s) {
  const f = s.flight, t = s.telemetry;
  if (f.phase === "taxi_out") return 1;
  if (f.phase === "landed") return 6;
  if (f.phase !== "airborne") return 0;
  if (!t) return airStage;
  if (f.takeoff && t.timestamp - f.takeoff < 60) return 2;
  if (t.vs_fpm > 400) airStage = 3;
  else if (t.vs_fpm < -400) airStage = 5;
  else if (t.alt_ft >= (f.max_alt_ft || 0) - 1500) airStage = 4;
  return airStage;
}

// The current flight, as the pages show it: null with no flight and no plan.
function liveInfo() {
  const s = lastSnapshot;
  if (!s) return null;
  const f = s.flight, t = s.telemetry, p = s.plan;
  const planned = !!(p && (!f.flight_id || f.plan_id === p.ofp_id));
  if (f.phase === "idle" && !planned) return null;
  const pr = planned ? s.progress : null;
  const stage = flightStage(s);
  let frac = null;
  if (f.phase === "landed") frac = 1;
  else if (pr?.total_nm > 0) frac = Math.max(0, Math.min(1, 1 - pr.to_go_nm / pr.total_nm));
  const start = f.block_off || f.takeoff;
  return {
    s, f, t, p, pr, planned, stage, frac, start,
    dep: planned ? p.origin : f.dep_ident || null,
    arr: planned ? p.destination : null,
    aircraft: (planned && p.aircraft_icao) || t?.aircraft || "",
    callsign: (planned && p.callsign) || f.callsign || "",
    elapsed: start && t ? t.timestamp - start : null,
    eta: pr?.dest_eta || null,
  };
}
function stageLabel(i) {
  if (!i) return { text: lastSnapshot?.flight?.phase === "idle" ? "Planned" : "Preflight", cls: "idle" };
  return { text: i >= 2 && i <= 5 ? `In flight · ${STAGES[i]}` : STAGES[i], cls: "" };
}

// The route boxes on the dashboard and live pages sit on a small still map with the same base
// map as the live map (the one picked under Layers), made the first time the box is drawn.
// They fill the window, so they're drawn again when their size changes.
const pageSizes = new ResizeObserver(() => renderPages(true));
function routeMapBase(el) {
  if (!el._mini) {
    el.innerHTML = `<div class="rm-tiles"></div><div class="rm-mark"></div><div class="rm-over"></div>`;
    el._mini = L.map(el.firstElementChild, {
      zoomControl: false, dragging: false, scrollWheelZoom: false, doubleClickZoom: false, boxZoom: false,
      keyboard: false, touchZoom: false, tap: false, zoomSnap: 0, fadeAnimation: false, zoomAnimation: false,
      inertia: false, worldCopyJump: false,
    }).setView([30, -40], 1);
    el._mini.attributionControl.setPrefix(false);
    pageSizes.observe(el);
    el._size = "";
  }
  const name = baseLayers[localStorage.getItem("fstrack.base")] ? localStorage.getItem("fstrack.base") : "Dark";
  if (el._baseName !== name) {
    if (el._base) el._mini.removeLayer(el._base);
    el._borders?.remove();
    el._borders = name === "Satellite" ? satelliteBorders().addTo(el._mini) : null;
    const src = baseLayers[name];
    el._base = L.tileLayer(src._url, { ...src.options }).addTo(el._mini);
    el._baseName = name;
  }
  const size = `${el.clientWidth}x${el.clientHeight}`;
  if (el._size !== size) { el._mini.invalidateSize({ animate: false }); el._size = size; el._fit = ""; }
  return el._mini;
}

// The flown line coloured by altitude, as on the live map (same scale, so the same colours):
// one SVG path per run of points of one colour, each run sharing its end with the next.
function altRuns(pts, path) {
  const runs = [];
  for (let i = 0; i < pts.length - 1; i++) {
    const key = trailScale.key(pts[i][2], pts[i][3]), run = runs[runs.length - 1];
    if (run && run.key === key) run.pts.push(pts[i + 1]);
    else runs.push({ key, pts: [pts[i], pts[i + 1]] });
  }
  return runs.map((r) => `<path d="${path(r.pts)}" fill="none" stroke="${trailScale.color(r.key)}" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/>`).join("");
}

// The part of the world the plan takes up, as [south, north, west, east]. It stays put while the
// flight is on (or near) the route; only a flight well off it widens the view, and then in big
// steps (a quarter of the route's size, then half, then all of it), so the map never creeps.
function planView(plan, flight) {
  const box = (pts) => pts.reduce(([s, n, w, e], [la, lo]) => [Math.min(s, la), Math.max(n, la), Math.min(w, lo), Math.max(e, lo)], [90, -90, 1e9, -1e9]);
  const b = box(plan), f = box(flight), span = Math.max(b[1] - b[0], b[3] - b[2], 0.5);
  const extra = (over) => (over <= span * 0.05 ? 0 : span * 0.25 * 2 ** Math.max(0, Math.ceil(Math.log2(over / (span * 0.25)))));
  return [Math.max(-85, b[0] - extra(b[0] - f[0])), Math.min(85, b[1] + extra(f[1] - b[1])),
    b[2] - extra(b[2] - f[2]), b[3] + extra(f[3] - b[3])];
}

// The whole world, still, for when there's no plan: filling the box, from 78°N to 58°S when it's
// tall enough. A wider box loses some of the far north and south (never where the aircraft is),
// and one wider still shows the world's sides twice.
const WORLD_MAX_ASPECT = 2.3;
function fitWorld(el, mini, lat, W, H) {
  const y = (la) => L.CRS.EPSG3857.latLngToPoint(L.latLng(la, 0), 0).y;  // of the world's 256 px at zoom 0
  const at = [y(Math.min(85, Math.ceil((lat + 3) / 5) * 5)), y(Math.max(-85, Math.floor((lat - 3) / 5) * 5))];
  const scale = Math.max(1, Math.min(W / 256, (H * WORLD_MAX_ASPECT) / 256)), half = H / scale / 2;
  let mid = (y(78) + y(-58)) / 2;
  if (at[0] < mid - half) mid = at[0] + half;
  else if (at[1] > mid + half) mid = at[1] - half;
  const key = `world ${mid.toFixed(2)}`;
  if (el._fit === key) return;
  mini.setView(L.CRS.EPSG3857.pointToLatLng(L.point(128, mid), 0), Math.log2(scale), { animate: false });
  el._fit = key;
}

// The route (plan, flown line, aircraft) drawn over that map, as an SVG the size of `el`.
function drawRouteMap(el, { halo = false } = {}) {
  const W = el.clientWidth, H = el.clientHeight;
  if (!W || !H) return;
  const mini = routeMapBase(el), over = el.lastElementChild;
  // The loaded plan is always drawn, also while the flight in progress is not the one it was made for.
  const fixes = currentPlan?.fixes?.length > 1 ? currentPlan.fixes.filter((f) => !isStep(f)) : null;
  // Plan longitudes continuous from its origin; the flown line moved onto the same copy of the world.
  const plan = [];
  if (fixes) fixes.forEach((x, i) => { const prev = i ? plan[i - 1][1] : x.lon; plan.push([x.lat, x.lon + 360 * Math.round((prev - x.lon) / 360)]); });
  const step = Math.max(1, Math.ceil(trailPts.length / 600));
  let flown = trailPts.filter((_, i) => i % step === 0 || i === trailPts.length - 1).map((p) => [p[0], p[1], p[2], p[3]]);
  const pos = own.shown || (lastSnapshot?.telemetry && { lat: lastSnapshot.telemetry.lat, lon: lastSnapshot.telemetry.lon, hdg: lastSnapshot.telemetry.heading });
  let plane = null, spot = lastLanding && touchdownAt(trailPts, lastLanding.t);
  if (pos) { const ref = flown.length ? flown[flown.length - 1][1] : pos.lon; plane = [pos.lat, pos.lon + 360 * Math.round((ref - pos.lon) / 360)]; }
  if (plan.length && (flown.length || plane)) {
    const ref = (flown[0] || plane)[1], sh = 360 * Math.round((plan[0][1] - ref) / 360);
    if (spot) spot = [spot[0], spot[1] + sh];
    flown = flown.map(([a, b, alt, gnd]) => [a, b + sh, alt, gnd]);
    if (plane) plane = [plane[0], plane[1] + sh];
  } else if (plane) {  // no plan: the aircraft on the middle copy of the world, its line with it
    const sh = -360 * Math.round(plane[1] / 360);
    if (spot) spot = [spot[0], spot[1] + sh];
    flown = flown.map(([a, b, alt, gnd]) => [a, b + sh, alt, gnd]);
    plane = [plane[0], plane[1] + sh];
  }
  const all = [...plan, ...flown, ...(plane ? [plane] : [])];
  if (!all.length) {
    fitWorld(el, mini, 0, W, H);
    const mark = el.querySelector(".rm-mark");
    mark.innerHTML = mark._html = "";
    over.innerHTML = `<div class="rm-empty">Your aircraft shows here once the sim is connected.</div>`;
    return;
  }
  if (!plan.length) fitWorld(el, mini, (plane || all[0])[0], W, H);
  else {
    const [s, n, w, e] = planView(plan, all), fit = [s, n, w, e].map((v) => v.toFixed(2)).join();
    if (el._fit !== fit) {
      const pad = Math.max(6, Math.round(Math.min(W, H) * 0.16));
      mini.fitBounds([[s, w], [n, e]], { padding: [pad, pad], maxZoom: 11, animate: false });
      el._fit = fit;
    }
  }
  const P = ([la, lo]) => { const p = mini.latLngToContainerPoint([la, lo]); return [p.x, p.y]; };
  const path = (pts) => pts.map((p, i) => { const [x, y] = P(p); return `${i ? "L" : "M"}${x.toFixed(1)} ${y.toFixed(1)}`; }).join("");
  const ends = [];
  if (plan.length) {
    for (const [pt, ident, below] of [[plan[0], currentPlan.origin?.icao, true], [plan[plan.length - 1], currentPlan.destination?.icao, true]]) {
      const [x, y] = P(pt);
      ends.push(`<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="6" fill="#0D141B" stroke="#E6EDF3" stroke-width="2"/>
        <text x="${x.toFixed(1)}" y="${(y + (below ? 26 : -14)).toFixed(1)}" fill="#E6EDF3" stroke="#0B1117" stroke-width="4" stroke-linejoin="round" paint-order="stroke" font-family="JetBrains Mono, monospace" font-size="14" font-weight="600" text-anchor="middle">${esc(ident || "")}</text>`);
    }
  }
  let planeSvg = "";
  if (plane) {
    const [x, y] = P(plane);
    planeSvg = `${halo ? `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="22" fill="none" style="stroke: var(--accent)" stroke-opacity="0.35" stroke-width="1.5"/>` : ""}
      <g transform="translate(${x.toFixed(1)} ${y.toFixed(1)}) rotate(${((pos.hdg || 0) - 90).toFixed(1)})"><path d="M13 0L-8 -9L-4 0L-8 9Z" fill="#E6EDF3" stroke="#0B1117" stroke-width="1.5" stroke-linejoin="round"/></g>`;
  }
  // Where it touched down, under the aircraft. Changed only when it has to be, so that pointing at
  // it isn't interrupted each time the map is drawn.
  const mark = el.querySelector(".rm-mark");
  const [mx, my] = spot ? P(spot) : [0, 0];
  const markHtml = spot ? `<div class="td-mark${mx > W - 160 ? " flip" : ""}" style="left: ${mx.toFixed(1)}px; top: ${my.toFixed(1)}px">${landingMark(lastLanding.vs, lastLanding.g)}</div>` : "";
  if (mark._html !== markHtml) { mark.innerHTML = markHtml; mark._html = markHtml; }
  over.innerHTML = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Route map">
    ${plan.length ? `<path d="${path(plan)}" fill="none" stroke="#0B1117" stroke-opacity="0.55" stroke-width="5"/>
      <path d="${path(plan)}" fill="none" stroke="${PLAN_COLOR}" stroke-width="2.5" stroke-opacity="0.5"/>` : ""}
    ${flown.length > 1 ? `<path d="${path(flown)}" fill="none" stroke="#0B1117" stroke-opacity="0.6" stroke-width="6" stroke-linecap="round" stroke-linejoin="round"/>${altRuns(flown, path)}` : ""}
    ${ends.join("")}${planeSvg}</svg>`;
}

function tile(label, value, sub = "", cls = "") {
  return `<div class="tile"><span>${label}</span><b>${value}</b>${sub ? `<span class="sub ${cls}">${sub}</span>` : ""}</div>`;
}

function renderDashboard() {
  if (view !== "dashboard") return;
  const h = new Date().getHours();
  $("dash-greeting").textContent = h >= 5 && h < 12 ? "Good morning" : h >= 12 && h < 18 ? "Good afternoon" : h >= 18 && h < 22 ? "Good evening" : "Good night";
  $("dash-date").textContent = new Date().toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "long" });

  // Totals
  const done = flightsCache.filter((f) => f.status !== "active");
  const hours = done.reduce((a, f) => a + blockSecs(f), 0) / 3600;
  const monthStart = new Date(new Date().getFullYear(), new Date().getMonth(), 1).getTime() / 1000;
  const monthH = done.filter((f) => (flightStart(f) || 0) >= monthStart).reduce((a, f) => a + blockSecs(f), 0) / 3600;
  const airports = new Set(done.flatMap((f) => [f.dep_ident, f.arr_ident]).filter(Boolean));
  const nm = done.reduce((a, f) => a + (f.distance_nm || 0), 0);
  const rates = done.map((f) => f.landing_vs_fpm).filter((v) => v != null);
  const avg = (v) => v.reduce((a, x) => a + x, 0) / v.length;
  const last10 = rates.slice(0, 10);
  const tiles = tile("Total flight time", `${hours.toFixed(1)}<small> h</small>`, monthH ? `+${monthH.toFixed(1)} h this month` : "None yet this month", monthH ? "good" : "")
    + tile("Flights logged", fmtInt(done.length), `${airports.size} airport${airports.size === 1 ? "" : "s"} visited`)
    + tile("Distance flown", `${fmtInt(nm)}<small> nm</small>`, nm ? `≈ ${(nm / AROUND_EARTH_NM).toFixed(1)} × around the Earth` : "")
    + tile("Avg touchdown rate", rates.length ? `${minus(Math.round(avg(rates)))}<small> fpm</small>` : "—",
      rates.length > 1 ? `Last ${last10.length}: ${fpmText(avg(last10))}` : rates.length ? "" : "No landings yet",
      rates.length > 1 ? { "lr-good": "good", "lr-ok": "warn", "lr-hard": "bad" }[lrClass(avg(last10))] : "");
  if ($("dash-tiles").dataset.html !== tiles) { $("dash-tiles").innerHTML = tiles; $("dash-tiles").dataset.html = tiles; }

  // The current flight
  const L_ = liveInfo(), box = $("dash-active");
  if (!L_) {
    if (box.dataset.mode !== "empty") box.innerHTML = `<div class="af-empty">
      <span class="ph-kicker accent idle"><i class="dot"></i>No flight in progress</span>
      <h2>Ready when you are</h2>
      <p>Start a flight in your sim: FSTrack starts logging as soon as you leave the gate. Import your SimBrief plan to see
        the route, times and progress here.</p>
      <div class="row wrap"><button class="btn" data-goto="plan" type="button">Flight plan</button>
        <button class="btn primary" data-goto="map" type="button">Open live map</button></div></div>
      <div id="da-map" class="routemap world"></div>`;
    box.dataset.mode = "empty";
    drawRouteMap($("da-map"));
  } else {
    if (box.dataset.mode !== "flight") {
      box.dataset.mode = "flight";
      box.innerHTML = `<div class="af-head"><div class="ph-text"><span class="ph-kicker accent" id="da-kicker"></span>
          <h2 id="da-route"></h2><span class="ph-sub" id="da-sub"></span></div>
        <div class="af-figs"><div><span>GS</span><b id="da-gs"></b></div><div><span>Remaining</span><b id="da-rem"></b></div>
          <div><span>ETA</span><b id="da-eta"></b></div></div></div>
        <div id="da-map" class="routemap"></div>
        <div class="af-foot"><div class="bar"><i id="da-bar"></i></div>
          <div class="row between"><span id="da-left"></span><span id="da-right"></span></div></div>`;
    }
    const { t, f, pr } = L_;
    const st = stageLabel(L_.stage);
    $("da-kicker").className = `ph-kicker accent ${st.cls}`;
    $("da-kicker").innerHTML = `<i class="dot"></i>${esc(st.text)}`;
    $("da-route").textContent = `${L_.dep || "····"} → ${L_.arr || "····"}`;
    $("da-sub").textContent = [L_.aircraft, t?.registration, L_.callsign, t && !t.on_ground ? flText(t.alt_ft) : ""].filter(Boolean).join(" · ");
    $("da-gs").textContent = t ? `${fmtInt(t.ground_speed_kt)} kt` : "—";
    $("da-rem").textContent = pr ? `${fmtInt(pr.to_go_nm)} nm` : "—";
    $("da-eta").textContent = L_.eta ? zulu(L_.eta) : "—";
    $("da-bar").style.width = `${((L_.frac ?? 0) * 100).toFixed(1)}%`;
    $("da-left").textContent = L_.start ? `${f.block_off ? "Off block" : "Departed"} ${zulu(L_.start)}${L_.elapsed != null ? ` · ${fmtMins(L_.elapsed / 60)} elapsed` : ""}` : "Not departed yet";
    $("da-right").textContent = L_.frac != null ? `${Math.round(L_.frac * 100)}% complete${untilText(L_.eta) ? ` · lands ${untilText(L_.eta)}` : ""}` : `${fmtInt(f.distance_nm)} nm flown`;
    $("da-map").classList.toggle("world", !(currentPlan?.fixes?.length > 1));
    drawRouteMap($("da-map"));
  }

  // Recent flights
  const recent = flightsCache.slice(0, Math.max(6, Math.floor((innerHeight - 400) / 72)));  // as many as fit
  const html = recent.length ? recent.map((f) => `<button type="button" data-id="${f.id}">
      <span class="r">${esc(f.dep_ident || "????")} → ${esc(f.arr_ident || "????")}</span><span class="x">${ratingChip(f)}</span>
      <span class="m">${shortDate(flightStart(f))} · ${esc(f.aircraft || "Unknown")}</span>
      <span class="m x">${blockSecs(f) ? fmtDur(blockSecs(f)) : "—"} · ${fmtInt(f.distance_nm)} nm</span></button>`).join("")
    : `<p class="empty-note">Your flights will show here.</p>`;
  if ($("dash-recent").dataset.html !== html) { $("dash-recent").innerHTML = html; $("dash-recent").dataset.html = html; }
}
$("dash-recent").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-id]");
  if (b) showFlight(+b.dataset.id);
});
let resizeTimer = null;
addEventListener("resize", () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => { renderPages(true); if (view === "logbook") renderLogbook(); }, 150);
});
$("dash-open-map").addEventListener("click", () => setView("map"));
$("dash-import").addEventListener("click", () => { setView("plan"); $("sb-import").click(); });

function renderLive() {
  const L_ = liveInfo(), s = lastSnapshot;
  const t = s?.telemetry, f = s?.flight;
  const val = (v, unit) => (v == null ? "—" : `${v}${unit ? `<small> ${unit}</small>` : ""}`);
  $("lf-alt").innerHTML = val(t && fmtInt(t.alt_ft), "ft");
  $("lf-vs").innerHTML = val(t && `${t.vs_fpm > 50 ? "+" : ""}${minus(fmtInt(Math.round(t.vs_fpm / 10) * 10))}`, "fpm");
  $("lf-ias").innerHTML = val(t && fmtInt(t.ias_kt), "kt");
  $("lf-gs").innerHTML = val(t && fmtInt(t.ground_speed_kt), "kt");
  $("lf-hdg").innerHTML = val(t && `${String(Math.round(t.heading) % 360).padStart(3, "0")}°`);
  $("lf-agl").innerHTML = val(t && fmtInt(t.on_ground ? 0 : t.agl_ft), "ft");
  $("lf-pos").textContent = t ? `${Math.abs(t.lat).toFixed(2)}°${t.lat >= 0 ? "N" : "S"} ${Math.abs(t.lon).toFixed(2)}°${t.lon >= 0 ? "E" : "W"}` : "";

  const st = stageLabel(L_ ? L_.stage : 0);
  $("lf-kicker").className = `ph-kicker accent ${L_ ? st.cls : "idle"}`;
  $("lf-kicker").innerHTML = `<i class="dot"></i>${esc(L_ ? st.text : s?.connected ? "No flight" : "Sim not connected")}${L_?.elapsed != null ? ` · ${esc(fmtMins(L_.elapsed / 60))}` : ""}`;
  $("lf-title").innerHTML = L_ ? `${esc(L_.dep || "····")} <span class="arrow">→</span> ${esc(L_.arr || "····")}` : "No flight in progress";
  const names = L_?.planned && currentPlan ? [currentPlan.origin?.name, currentPlan.destination?.name].filter(Boolean).join(" → ") : "";
  $("lf-sub").textContent = L_ ? [names, L_.aircraft, t?.registration, L_.callsign, s.sim].filter(Boolean).join(" · ")
    : "FSTrack starts a flight as soon as you leave the gate.";
  $("lf-ofp").classList.toggle("hidden", !(L_?.planned && currentPlan?.has_ofp));

  // Figures beside the instruments
  const pr = L_?.pr, rows = [];
  if (pr) {
    rows.push(["Next fix", `${esc(pr.next.ident)} · ${fmtInt(pr.next.dist_nm)} nm`]);
    rows.push(["Distance remaining", `${fmtInt(pr.to_go_nm)} nm`]);
    if (pr.tod_nm != null) rows.push(["Top of descent", `in ${fmtInt(pr.tod_nm)} nm`, "warn"]);
  }
  if (f?.flight_id) rows.push(["Flown", `${fmtInt(f.distance_nm)} nm`]);
  if (t?.fuel_kg != null) rows.push(["Fuel on board", fmtWeight(t.fuel_kg)]);
  if (f?.landing_vs_fpm != null) rows.push(["Landing", landingHtml(f.landing_vs_fpm, f.landing_g)]);
  if (L_?.eta) rows.push(["Estimated arrival", `${zulu(L_.eta)}${untilText(L_.eta) ? ` · ${untilText(L_.eta)}` : ""}`, "accent"]);
  if (!rows.length) rows.push(["Max altitude", f?.max_alt_ft ? `${fmtInt(f.max_alt_ft)} ft` : "—"]);
  $("lf-kv").innerHTML = rows.map(([k, v, c]) => `<div><span>${k}</span><span class="${c || ""}">${v}</span></div>`).join("");
  $("lf-next").textContent = pr ? `Next ${pr.next.ident} · ${fmtInt(pr.next.dist_nm)} nm` : "";
  $("lf-next").classList.toggle("hidden", !pr);

  // Flight phases, with the time each started (or should)
  const stage = L_ ? L_.stage : -1;
  const max = f?.max_alt_ft || 0;
  let cruiseAt = null, descentAt = null;
  if (stage >= 4 && max) {
    for (const p of trailPts) if (p[4] >= (f.takeoff || 0) && p[2] >= max - 1000) { cruiseAt ??= p[4]; if (stage >= 5) descentAt = p[4]; }
  }
  const todEta = pr?.tod_nm != null && t?.ground_speed_kt > 50 ? t.timestamp + (pr.tod_nm / t.ground_speed_kt) * 3600 : null;
  const times = [null, f?.block_off, f?.takeoff, f?.takeoff, cruiseAt, descentAt, f?.phase === "airborne" ? null : f?.landing];
  const expected = [null, null, null, null, null, todEta, L_?.eta];
  // One bar, filled to where the flight is: through the stages, and partway through the one it's
  // in by time when the next one's start is known (cruise until the expected top of descent, say).
  const nowT = t?.timestamp || Date.now() / 1000, last = STAGES.length - 1;
  let frac = 0;
  if (stage > 0 && stage < last) {
    const from = times[stage], to = times[stage + 1] || expected[stage + 1];
    frac = from && to && to > from ? Math.min(0.95, Math.max(0, (nowT - from) / (to - from))) : 0.3;
  }
  const fill = stage < 0 ? 0 : Math.min(1, (stage + frac) / last) * 100;
  const stops = STAGES.map((name, i) => {
    const cls = i < stage || (i === last && stage === last) ? "done" : i === stage ? "now" : "";
    const when = i === stage && i !== 0 && i !== last ? "Now" : times[i] ? zulu(times[i]) : i > stage && expected[i] ? `~${zulu(expected[i])}` : "—";
    return `<li class="${cls}" style="left: ${((i / last) * 100).toFixed(2)}%"><b></b><span>${name}</span><small>${when}</small></li>`;
  }).join("");
  $("lf-phases").innerHTML = `<div class="pb-rail"><i style="width: ${fill.toFixed(2)}%"></i></div><ol class="pb-stops">${stops}</ol>`;

  // Vertical profile: flown against planned, by distance
  renderLiveProfile(L_);

  // Events, newest first
  const evs = (s?.events || []).map((e) => ({ t: e.t, text: eventText(e.event) })).filter((e) => e.text).reverse().slice(0, 8);
  $("lf-events").innerHTML = evs.length ? evs.map((e) => `<div><span>${zulu(e.t)}</span><span>${esc(e.text)}</span></div>`).join("")
    : `<p class="none">Block off, takeoff, landing and block on show here as they happen.</p>`;

  drawRouteMap($("lf-route"), { halo: true });
}
$("lf-ofp").addEventListener("click", () => openOfp("api/plan/ofp"));

function renderLiveProfile(L_) {
  const el = $("lf-profile"), W = el.clientWidth || 600, H = 150;
  // Flown: altitude against distance along the line.
  const step = Math.max(1, Math.ceil(trailPts.length / 500));
  const flown = [];
  let dist = 0;
  for (let i = 0; i < trailPts.length; i++) {
    if (i) dist += distNm({ lat: trailPts[i - 1][0], lon: trailPts[i - 1][1] }, { lat: trailPts[i][0], lon: trailPts[i][1] });
    if (i % step === 0 || i === trailPts.length - 1) flown.push([dist, trailPts[i][2] ?? 0]);
  }
  // Planned: the plan's altitudes at its fixes, when the plan is this flight's.
  const fixes = L_?.planned && currentPlan?.fixes ? currentPlan.fixes : [];
  const plan = [];
  fixes.forEach((x, i) => {
    const end = i === 0 || i === fixes.length - 1;
    const alt = end ? (i ? currentPlan.destination?.elev_ft : currentPlan.origin?.elev_ft) ?? 0 : x.alt_ft;
    if (alt != null && x.cum_nm != null) plan.push([x.cum_nm, alt]);
  });
  $("lf-prof-note").textContent = plan.length > 1 ? "Flown vs planned" : "Flown";
  if (flown.length < 2 && plan.length < 2) {
    el.innerHTML = `<p class="muted small" style="margin:0">The profile draws as you fly.</p>`;
    return;
  }
  const maxX = Math.max(1, plan.length ? plan[plan.length - 1][0] : 0, dist);
  const maxY = Math.max(1000, ...flown.map((p) => p[1]), ...plan.map((p) => p[1])) * 1.12;
  const P = ([x, y]) => `${((x / maxX) * W).toFixed(1)},${(H - 8 - (y / maxY) * (H - 16)).toFixed(1)}`;
  const last = flown[flown.length - 1];
  const top = Math.max(...flown.map((p) => p[1]), ...plan.map((p) => p[1]), 0);
  el.innerHTML = `<svg class="profile-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="Altitude profile">
      <path d="M0 ${H * 0.27}H${W}M0 ${H * 0.57}H${W}M0 ${H * 0.87}H${W}" stroke="#1C2630" stroke-width="1"/>
      ${plan.length > 1 ? `<polyline points="${plan.map(P).join(" ")}" fill="none" stroke="#3A4A5A" stroke-width="2" stroke-dasharray="6 6"/>` : ""}
      ${flown.length > 1 ? `<polyline points="${flown.map(P).join(" ")}" fill="none" style="stroke: var(--accent)" stroke-width="2.5" stroke-linejoin="round"/>` : ""}
      ${last ? `<circle cx="${P(last).split(",")[0]}" cy="${P(last).split(",")[1]}" r="5" fill="#E6EDF3"/>` : ""}
    </svg>
    <div class="prof-axis"><span>${esc(L_?.dep || "")}</span><span>${top ? flText(top) : ""}</span><span>${esc(L_?.arr || "")}</span></div>`;
}

// ----------------------------------------------------------------- update
let pageVersion = null;
let lastSnapshot = null;
const DISMISS_KEY = "fstrack.dismissedUpdate";

function showToast(msg) {
  const el = $("toast");
  el.textContent = msg;
  el.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add("hidden"), 5000);
}

function renderUpdate(u) {
  $("version").textContent = `v${u.current}`;
  const banner = $("update-banner");
  const busy = u.status === "downloading" || u.status === "restarting";
  const dismissed = localStorage.getItem(DISMISS_KEY) === u.latest;
  const show = u.available && (busy || u.status === "failed" || !dismissed);
  banner.classList.toggle("hidden", !show);
  $("update-chip").classList.toggle("hidden", !u.available || show);
  if (!show) return;

  let text = `<b>FSTrack ${esc(u.latest)} is available.</b> You have ${esc(u.current)}.`;
  if (u.status === "downloading") text = `<b>Downloading FSTrack ${esc(u.latest)}…</b> ${Math.round(u.progress * 100)}%`;
  if (u.status === "restarting") text = `<b>Installing FSTrack ${esc(u.latest)}.</b> FSTrack is restarting, this page reloads on its own.`;
  if (!u.can_self_update && !busy) text += `<div class="muted">Download the new FSTrack.exe and replace your current one.</div>`;
  if (u.status === "failed" && u.error) text += `<div class="err">${esc(u.error)}</div>`;
  $("update-text").innerHTML = text;

  banner.querySelector(".progress").classList.toggle("hidden", !busy);
  $("update-bar").style.width = `${u.status === "restarting" ? 100 : Math.round(u.progress * 100)}%`;
  $("update-actions").classList.toggle("hidden", busy);
  $("update-now").classList.toggle("hidden", !u.can_self_update);
  $("update-now").textContent = u.status === "failed" ? "Try again" : "Update now";
  $("update-download").classList.toggle("hidden", u.can_self_update);
  $("update-download").href = u.notes_url || "#";
  $("update-notes").href = u.notes_url || "#";
}

$("update-now").addEventListener("click", async () => {
  const phase = lastSnapshot?.flight?.phase;
  if (phase && phase !== "idle" &&
      !await askConfirm("A flight is in progress. Updating restarts FSTrack, which ends the current flight " +
                        "(it is kept in the logbook as incomplete). Update anyway?", "Update")) return;
  const r = await fetch("api/update/install", { method: "POST" });
  if (!r.ok) showToast((await r.json()).detail || "Update failed to start");
});
$("update-later").addEventListener("click", () => {
  if (lastSnapshot?.update?.latest) localStorage.setItem(DISMISS_KEY, lastSnapshot.update.latest);
  renderUpdate(lastSnapshot.update);
});
$("update-chip").addEventListener("click", () => {
  localStorage.removeItem(DISMISS_KEY);
  renderUpdate(lastSnapshot.update);
});
$("version").addEventListener("click", async () => {
  showToast("Checking for updates…");
  const u = await (await fetch("api/update/check", { method: "POST" })).json();
  if (u.available) { localStorage.removeItem(DISMISS_KEY); renderUpdate(u); showToast(`FSTrack ${u.latest} is available`); }
  else showToast(u.error || `You're up to date (v${u.current})`);
});

// ------------------------------------------------------------- SayIntentions.AI
// While a SayIntentions flight runs on this PC: its radio transcript, clearances, ATIS and the
// frequencies to use (Live flight page), and your gate (map).
// FSTrack's server talks to SayIntentions; asked every 5 s while one of those views is open.
let si = null;
let siCommsKey = "", siMapKey = "";
const siLayer = L.layerGroup();
addOverlay(siLayer, "SayIntentions gate", true);
// What a frequency is for, in the order a flight uses them. Each source has its own words for the
// same position ("DEL", "CLNC DEL", "CLEARANCE"), so they're matched by pattern: by its type first,
// then by its name.
const FREQ_KINDS = [
  ["atis", /ATIS/, "ATIS", "Recorded weather and runways in use. Listen to it first."],
  ["clr", /CLEAR|CLE?A?RA?NC|CLNC|CLD|^DEL|DELIV|^CD$|PRE.?TAXI|GCCD/, "Clearance delivery", "Your flight plan clearance, before pushback."],
  ["gnd", /GND|GROUND|RMP|RAMP|APRON|^SMC/, "Ground", "Pushback, and taxi to and from the runway."],
  ["twr", /TWR|TOWER/, "Tower", "Takeoff and landing clearance."],
  ["appdep", /A\/D|APP.*DEP|TCA|TMA|RDR|RADAR/, "Approach and departure", "Radar control after takeoff, and on the way in to land."],
  ["dep", /DEP/, "Departure", "Radar control after takeoff, while you climb out."],
  ["app", /APP|ARR|^DIR|GCA/, "Approach", "Radar control on the way in to land."],
  ["ctr", /CTR|CNTR|CENT|^ACC$|ARTC|CONTROL|OCEANIC/, "Center", "En route, above approach and departure."],
  ["ctaf", /CTAF|UNIC|^ATF$|^MF$|A\/[AG]|TIBA|MULTI/, "Unicom / CTAF", "No controller: pilots tell each other what they're doing."],
  ["wx", /A[WS]OS|WEATHER|^WX|^PTD$/, "Weather station", "Automatic weather report."],
  ["info", /AFIS|INFO|FIS|RADIO|RDO|RCO|FSS|FIA/, "Information / radio", "Flight information and advice, not clearances."],
  ["other", /^/, "Other", "Airport operations and other services."],
];
const freqKind = (type, name = "") => {
  for (const text of [type, name]) {
    const t = String(text || "").trim().toUpperCase(), k = FREQ_KINDS.findIndex(([, re], i) => i < FREQ_KINDS.length - 1 && re.test(t));
    if (k >= 0) return k;
  }
  return FREQ_KINDS.length - 1;
};
const siRank = (t) => freqKind(t);
const siFreq = (f) => { const n = parseFloat(f); return Number.isFinite(n) ? n.toFixed(3) : String(f || ""); };

// Everything on the ATC page and the map; elsewhere only whether it's running, for the ATC tab.
async function pollSI() {
  if (STANDALONE || document.hidden) return;
  const full = view === "atc" || view === "map", was = !!si?.running;
  try {
    const r = await fetch(`api/sayintentions${full ? "" : "?brief=1"}`);
    if (!r.ok) return;
    const d = await r.json();
    si = full ? d : d.running ? { ...si, ...d } : null;
  } catch { return; }
  renderSI();
  $("atc-tab").classList.toggle("hidden", !si?.running);
  if (view === "atc" && !si?.running) {  // closed while its page was open
    setView("live");
    if (was) showToast("SayIntentions isn't running any more");
  }
}
setInterval(pollSI, 5000);

function siHere() {
  return (si?.airspace?.frequencies || []).filter((f) => f.here).sort((a, b) => siRank(a.type) - siRank(b.type));
}

function renderSI() {
  const on = !!si?.running, fl = si?.flight || {};
  const here = siHere();
  $("si-sub").textContent = [fl.callsign, here.length ? `${here[0].callsign || here[0].type} ${siFreq(here[0].freq)}` : ""].filter(Boolean).join(" · ");
  $("si-chip").classList.toggle("hidden", !(on && here.length));
  if (here.length) $("si-chip").innerHTML = `<span>${esc(here[0].callsign || here[0].type)}</span><b>${esc(siFreq(here[0].freq))}</b>`;
  renderSIMap(on ? si : null);
  if (!on) return;

  // The transcript, oldest first, kept scrolled to the newest unless you've scrolled up.
  const box = $("si-comms"), comms = si.comms || [];
  const key = `${si.transcript}|${si.comms_error}|${comms.length ? comms[comms.length - 1].id : ""}`;
  if (key !== siCommsKey) {
    siCommsKey = key;
    const atEnd = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
    box.innerHTML = !si.transcript
      ? `<p class="muted">Add your SayIntentions developer key in <button class="linkbtn" data-goto="settings" type="button">Settings</button>
          to see the radio transcript, ATIS and frequencies here, and to send ACARS messages.</p>`
      : (si.comms_error ? `<p class="err">${esc(si.comms_error)}</p>` : "")
        + (comms.length ? comms.map((c) => `<div class="si-msg${c.acars ? " acars" : ""}">
            <div class="si-meta"><span class="mono">${c.t ? esc(String(c.t).slice(11, 16)) + "Z" : ""}</span>
              ${esc(c.station || "")}${c.freq ? ` · <span class="mono">${esc(siFreq(c.freq))}</span>` : ""}${c.acars ? ` <i>ACARS</i>` : ""}</div>
            ${c.pilot ? `<p class="you">${esc(c.pilot)}</p>` : ""}${c.atc ? `<p class="atc">${esc(c.atc)}</p>` : ""}</div>`).join("")
          : `<p class="muted">Nothing said on the radio yet.</p>`);
    if (atEnd) box.scrollTop = box.scrollHeight;
  }
  $("si-acars").classList.toggle("hidden", !si.transcript);

  // What ATC has given you
  const rows = [];
  const add = (k, v, cls = "") => { if (v) rows.push(`<div><span>${k}</span><span class="${cls}">${esc(v)}</span></div>`); };
  add("Callsign", fl.callsign);
  if (si.squawk?.assigned) {
    const ok = si.squawk.matches !== false;
    rows.push(`<div><span>Squawk</span><span class="${ok ? "" : "warn"}">${esc(si.squawk.assigned)}${ok ? "" : ` (set ${esc(si.squawk.code || "—")})`}</span></div>`);
  }
  add("SID", fl.sid); add("STAR", fl.star);
  add("Departure runway", fl.dep_runway); add("Arrival runway", fl.arr_runway || fl.runway);
  add("Gate", fl.gate);
  add("Cleared for takeoff", fl.cleared_for_takeoff ? `Runway ${fl.cleared_for_takeoff}` : "", "good");
  add("Cleared to land", fl.cleared_for_landing ? `Runway ${fl.cleared_for_landing}` : "", "good");
  $("si-clear").innerHTML = rows.join("") || `<p class="muted">No clearance yet.</p>`;

  // Frequencies where you are: the one for your altitude first
  const near = [...here, ...(si.airspace?.frequencies || []).filter((f) => !f.here)].slice(0, 6);
  $("si-freqs").innerHTML = near.length ? `<h3 class="si-h">Frequencies</h3>${near.map((f) => `<div class="si-freq${f.here ? " here" : ""}">
      <b>${esc(siFreq(f.freq))}</b><span>${esc(f.callsign || f.type)}</span></div>`).join("")}` : "";

  // ATIS for your airports
  $("si-atis").innerHTML = Object.entries(si.airports || {}).filter(([, a]) => a.atis || a.metar).map(([code, a]) => {
    const wind = a.wind_dir != null && a.wind_kt != null ? ` · wind ${pad(Math.round(a.wind_dir) % 360).padStart(3, "0")}/${Math.round(a.wind_kt)}` : "";
    return `<details class="si-atis"><summary><b>${esc(code)}</b> ATIS${a.active_runway ? ` · runway ${esc(a.active_runway)}` : ""}${wind}</summary>
      ${a.atis ? `<p>${esc(a.atis)}</p>` : ""}${a.metar ? `<p class="mono small">${esc(a.metar)}</p>` : ""}${a.taf ? `<p class="mono small muted">${esc(a.taf)}</p>` : ""}</details>`;
  }).join("");
}

// On the map: the gate ATC gave you. (An airport's frequencies are on its card: click its code.)
function renderSIMap(s) {
  const fl = s?.flight || {};
  const key = JSON.stringify([fl.gate, fl.gate_lat, fl.gate_lon]);
  if (key === siMapKey) return;
  siMapKey = key;
  siLayer.clearLayers();
  if (fl.gate && fl.gate_lat != null && fl.gate_lon != null) {
    L.circleMarker([fl.gate_lat, fl.gate_lon], { radius: 6, color: "#0b1220", weight: 2, fillColor: "#4ADE80", fillOpacity: 1 })
      .bindTooltip(`Gate ${esc(fl.gate)}`, { permanent: true, direction: "right", offset: [8, 0], className: "wpt-label step" })
      .addTo(siLayer);
  }
}

$("si-acars").addEventListener("submit", async (e) => {
  e.preventDefault();
  const text = $("si-acars-text").value.trim();
  if (!text) return;
  const r = await fetch("api/sayintentions/acars", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text }) })
    .catch(() => null);
  const d = r ? await r.json().catch(() => ({})) : {};
  if (!r?.ok) { showToast(d.detail || "Couldn't send the message"); return; }
  $("si-acars-text").value = "";
  showToast("ACARS message sent");
  setTimeout(pollSI, 2500);
});
$("si-wilco").addEventListener("click", async () => {
  const r = await fetch("api/sayintentions/wilco", { method: "POST" }).catch(() => null);
  const d = r ? await r.json().catch(() => ({})) : {};
  if (!r?.ok) { showToast(d.detail || "SayIntentions didn't answer"); return; }
  showToast(d.accepted ? `Contact ${d.station || "the next controller"}${d.frequency ? ` on ${siFreq(d.frequency)}` : ""}` : d.message || "No frequency change to accept");
});

// ---------------------------------------------------- import from other trackers
// A CSV or JSON export from another tracker (Volanta, Little Navmap, a spreadsheet...): the server
// says what it found, which is shown before anything is added.
const IMPORT_COLS = { dep: "Departure", arr: "Arrival", start: "Off block", end: "On block", date: "Date", duration: "Duration",
  aircraft: "Aircraft", registration: "Registration", callsign: "Callsign", distance: "Distance", landing: "Landing rate", sim: "Simulator" };
let importFile = null;
$("lb-import").addEventListener("click", () => { $("lb-import-file").value = ""; $("lb-import-file").click(); });
$("lb-import-file").addEventListener("change", async () => {
  const file = $("lb-import-file").files[0];
  if (!file) return;
  if (file.size > 30e6) { showToast("That file is too big to import"); return; }
  importFile = { name: file.name, text: await file.text() };
  const r = await fetch("api/import/preview", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(importFile) })
    .catch(() => null);
  const d = r ? await r.json().catch(() => ({})) : {};
  if (!r?.ok) { showToast(d.detail || "Couldn't read that file"); return; }
  const n = (x) => `${fmtInt(x)} flight${x === 1 ? "" : "s"}`;
  $("import-text").innerHTML = d.new
    ? `<b>${n(d.new)}</b> to add from ${esc(importFile.name)}${d.found > d.new ? `, ${n(d.found - d.new)} already in your logbook` : ""}${
      d.skipped ? `, ${fmtInt(d.skipped)} row${d.skipped === 1 ? "" : "s"} without an airport or date left out` : ""}.${
      d.new > d.complete ? ` ${n(d.new - d.complete)} without both airports or an end time will be logged as incomplete${
        settings.logbook_keep === "complete" ? " (and not added: you keep only completed flights)" : ""}.` : ""}`
    : `Nothing new in ${esc(importFile.name)}: ${d.found ? "every flight in it is already in your logbook" : "no flights found"}.`;
  $("import-sample").innerHTML = d.sample?.length ? `<table class="ftable"><thead><tr><th>Date</th><th>Route</th><th>Aircraft</th>
    <th class="num">Block</th><th class="num">Distance</th><th class="num">Touchdown</th></tr></thead><tbody>${d.sample.map((f) => `<tr>
      <td>${shortDate(f.block_off)}</td><td class="route">${esc(f.dep_ident || "????")} → ${esc(f.arr_ident || "????")}</td>
      <td>${esc(f.aircraft || "—")}${f.registration ? ` <span class="muted">${esc(f.registration)}</span>` : ""}</td>
      <td class="num">${f.block_on ? fmtDur(f.block_on - f.block_off) : "—"}</td>
      <td class="num">${f.distance_nm != null ? `${fmtInt(f.distance_nm)} nm` : "—"}</td>
      <td class="num">${f.landing_vs_fpm != null ? `${minus(f.landing_vs_fpm)} fpm` : "—"}</td></tr>`).join("")}</tbody></table>` : "";
  $("import-cols").textContent = d.new ? `Read from the columns: ${Object.entries(d.columns).filter(([k]) => IMPORT_COLS[k])
    .map(([k, c]) => `${IMPORT_COLS[k]} ← ${c}`).join(" · ")}` : "";
  $("import-ok").classList.toggle("hidden", !d.new);
  await renderImportAircraft(d.new ? d.aircraft || [] : []);
  $("import-modal").classList.remove("hidden");
});
// One choice for each aircraft the file names: one in the hangar, or what it was detected as.
let importAircraft = [];
async function renderImportAircraft(found) {
  // Exports often name the type in full: "Boeing 737-800" is a B738, like the ones the sims report.
  importAircraft = found.map((a) => ({ ...a, auto: { ...a.auto, aircraft: typeCode(a.auto.aircraft) } }));
  try { const r = await fetch("api/hangar"); if (r.ok) hangarCache = await r.json(); } catch { /* the last one known */ }
  const mine = hangarCache.filter((a) => a.aircraft);
  const label = (a) => [acInfo(a.aircraft).code || a.aircraft || "unknown aircraft", a.registration, a.name].filter(Boolean).join(" · ");
  const options = mine.map((a, i) => `<option value="${i}">${esc(label(a))}</option>`).join("");
  const select = (attrs, first) => `<select ${attrs}>${first}${options ? `<optgroup label="Your hangar">${options}</optgroup>` : ""}</select>`;
  $("import-ac-rows").innerHTML = (found.length > 1 ? `<div class="iac"><span><b>All flights</b></span>${
    select('id="import-ac-all" aria-label="Aircraft for all flights"', `<option value="" hidden>Different aircraft</option><option value="auto" selected>Auto-detect each one</option>`)}</div>` : "")
    + importAircraft.map((a) => `<div class="iac"><span>${esc([a.aircraft, a.registration].filter(Boolean).join(" · ") || "No aircraft in the file")}
      <span class="muted">${fmtInt(a.flights)} flight${a.flights === 1 ? "" : "s"}</span></span>${
      select(`class="import-ac-pick" aria-label="Aircraft for ${esc([a.aircraft, a.registration].filter(Boolean).join(" ") || "flights without one")}"`,
        `<option value="auto">Auto-detect: ${esc(label(a.auto))}</option>`)}</div>`).join("");
  importAircraft.picks = mine;
  $("import-aircraft").classList.toggle("hidden", !found.length);
}
$("import-ac-rows").addEventListener("change", (e) => {
  const picks = [...document.querySelectorAll(".import-ac-pick")], all = $("import-ac-all");
  if (e.target === all) picks.forEach((s) => (s.value = all.value));
  else if (all) all.value = picks.every((s) => s.value === picks[0].value) ? picks[0].value : "";
});
$("import-cancel").addEventListener("click", () => $("import-modal").classList.add("hidden"));
$("import-ok").addEventListener("click", async () => {
  $("import-ok").disabled = true;
  const aircraft = [...document.querySelectorAll(".import-ac-pick")].map((s, i) => ({ aircraft: importAircraft[i].aircraft,
    registration: importAircraft[i].registration, ...(s.value === "auto" ? { to: importAircraft[i].auto, auto: true } : { to: importAircraft.picks[+s.value] }) }));
  const r = await fetch("api/import", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...importFile, aircraft }) })
    .catch(() => null);
  $("import-ok").disabled = false;
  const d = r ? await r.json().catch(() => ({})) : {};
  if (!r?.ok) { showToast(d.detail || "Couldn't import the flights"); return; }
  $("import-modal").classList.add("hidden");
  showToast(`Added ${fmtInt(d.added)} flight${d.added === 1 ? "" : "s"} to your logbook`);
  loadLogbook();
});

// --------------------------------------------------------------- settings
let settings = { simbrief_user: "", weight_unit: null };
const weightUnit = () => settings.weight_unit || currentPlan?.units || "kg";
function fmtWeight(kg) {
  if (kg == null) return "—";
  return weightUnit() === "lb" ? `${fmtInt(kg * 2.20462)} lb` : `${fmtInt(kg)} kg`;
}
// The time of day where clocks are `h` hours from UTC, written as fmtTime writes this device's own.
const fmtTimeAt = (ts, h) => new Date((ts + h * 3600) * 1000).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", timeZone: "UTC" });
const fmtTime = (ts) => (ts ? new Date(ts * 1000).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" }) : "—");

async function loadSettings() {
  try { settings = await (await fetch("api/settings")).json(); } catch { return; }
  $("set-simbrief").value = settings.simbrief_user || "";
  $("set-weight").value = settings.weight_unit || "";
  $("set-vatsim-record").checked = settings.vatsim_record !== false;
  $("set-version").textContent = pageVersion ? `v${pageVersion}` : "";
  document.querySelectorAll('input[name="logbook-keep"]').forEach((r) => (r.checked = r.value === (settings.logbook_keep || "all")));
  loadSISettings();
  loadDiscord();
  loadCleanup();
}
// Settings → Logbook: which flights are saved (applies as soon as it's picked), and removing
// the flights already logged that aren't complete.
document.querySelectorAll('input[name="logbook-keep"]').forEach((r) => r.addEventListener("change", async () => {
  const r2 = await fetch("api/settings", {
    method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ logbook_keep: r.value }),
  }).catch(() => null);
  if (!r2?.ok) { showToast("Couldn't save settings"); loadSettings(); return; }
  settings = await r2.json();
  showToast(r.value === "complete" ? "Only completed flights will be saved" : "All flights will be saved");
}));
// Settings → SayIntentions.AI: whether one of its flights is running, and the developer key.
async function loadSISettings() {
  $("si-key-remove").classList.toggle("hidden", !settings.sayintentions_key_set && !(STANDALONE && settings.sayintentions_account_set));
  $("si-key").placeholder = settings.sayintentions_key_set ? "Developer key saved (paste a new one to replace it)" : "Developer key";
  $("si-account").placeholder = settings.sayintentions_account_set ? "Account key saved (paste a new one to replace it)" : "Account key";
  if (STANDALONE) {  // no flight to show here, only airports
    const missing = [!settings.sayintentions_key_set && "developer key", !settings.sayintentions_account_set && "account key"].filter(Boolean);
    $("si-set-status").textContent = missing.length === 2 ? "" : missing.length ? `Still needed: your ${missing[0]}.` : "Both keys are saved. Tap an airport on the map for its ATIS and frequencies.";
    return;
  }
  let s = null;
  try { s = await (await fetch("api/sayintentions")).json(); } catch { /* offline */ }
  $("si-set-status").textContent = s?.running
    ? `SayIntentions flight running${s.flight?.callsign ? ` (${s.flight.callsign})` : ""}.${s.transcript ? s.comms_error ? ` ${s.comms_error}.` : " Transcript, ATIS and frequencies on." : ""}`
    : "No SayIntentions flight running on this PC right now.";
}
async function saveSIKeys(keys, saved) {
  const r = await fetch("api/settings", { method: "PUT", headers: { "Content-Type": "application/json" },
    body: JSON.stringify(keys) }).catch(() => null);
  if (!r?.ok) { showToast("Couldn't save settings"); return; }
  settings = await r.json();
  $("si-key").value = $("si-account").value = "";
  showToast(saved);
  loadSISettings();
}
$("si-key-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const dev = $("si-key").value.trim(), account = STANDALONE ? $("si-account").value.trim() : "";
  if (!dev && !account) return;
  saveSIKeys({ ...(dev && { sayintentions_dev_key: dev }), ...(account && { sayintentions_account_key: account }) },
    dev && account ? "Keys saved" : dev ? "Developer key saved" : "Account key saved");
});
$("si-key-remove").addEventListener("click", () => saveSIKeys(
  { sayintentions_dev_key: "", ...(STANDALONE && { sayintentions_account_key: "" }) }, STANDALONE ? "Keys removed" : "Developer key removed"));

// Settings → Discord: the flight on your Discord profile (applies as soon as it's switched).
const DISCORD_STATUS = {
  off: "", refused: "Discord didn't accept FSTrack. Switch this off and on to try again.", no_discord: "Waiting for the Discord app on this PC.", connected: "Connected to Discord.",
};
let discordTimer = null;
async function loadDiscord() {
  clearTimeout(discordTimer);
  if (STANDALONE) return;
  let s = null;
  try { const r = await fetch("api/discord"); if (r.ok) s = await r.json(); } catch { /* offline */ }
  $("discord-section").classList.toggle("hidden", !s);
  if (!s) return;
  $("discord-on").checked = !!settings.discord_presence;
  $("discord-status").textContent = DISCORD_STATUS[s.status] || "";
  clearTimeout(discordTimer);
  if (view === "settings" && s.status !== "off") discordTimer = setTimeout(loadDiscord, 3000);
}
$("discord-on").addEventListener("change", async () => {
  const r = await fetch("api/settings", { method: "PUT", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ discord_presence: $("discord-on").checked }) }).catch(() => null);
  if (!r?.ok) showToast("Couldn't save settings");
  else settings = await r.json();
  loadDiscord();
});

async function loadCleanup() {
  if (STANDALONE) return;
  let n = 0;
  try { n = (await (await fetch("api/flights/not-complete")).json()).count || 0; } catch { /* offline */ }
  $("lb-clean").classList.toggle("hidden", !n);
  $("lb-clean-text").textContent = `${n} flight${n === 1 ? "" : "s"} in your logbook ${n === 1 ? "isn't" : "aren't"} complete (an airport shown as ???? or ended early).`;
  $("lb-clean-btn").dataset.n = n;
}
$("lb-clean-btn").addEventListener("click", async () => {
  const n = +$("lb-clean-btn").dataset.n || 0;
  if (!await askConfirm(`Remove ${n} flight${n === 1 ? "" : "s"} that ${n === 1 ? "isn't" : "aren't"} complete from the logbook? This can't be undone.`, "Remove")) return;
  const r = await fetch("api/flights/not-complete", { method: "DELETE" }).catch(() => null);
  if (!r?.ok) { showToast("Couldn't remove the flights"); return; }
  const { deleted } = await r.json();
  showToast(`Removed ${deleted} flight${deleted === 1 ? "" : "s"}`);
  loadCleanup();
  loadLogbook();
});
$("settings-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const r = await fetch("api/settings", {
    method: "PUT", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      simbrief_user: $("set-simbrief").value, weight_unit: $("set-weight").value || null,
      ...(STANDALONE ? {} : { vatsim_record: $("set-vatsim-record").checked }),
    }),
  });
  if (!r.ok) { showToast("Couldn't save settings"); return; }
  settings = await r.json();
  $("set-saved").textContent = "Saved";
  setTimeout(() => ($("set-saved").textContent = ""), 2000);
});
$("set-check").addEventListener("click", () => $("version").click());

// ----------------------------------------------------------- phone app
// Inside the FSTrack Android app the page comes from this PC's phone listener: hide what
// only makes sense at the PC (pairing phones, installing FSTrack updates).
const IN_APP = /FSTrackAndroid/.test(navigator.userAgent) || STANDALONE;
if (IN_APP) document.body.classList.add("in-app");
// In the app: which PC (if any) it's connected to, and switching.
if (window.FSTrackAndroid?.isStandalone) {
  $("app-section").classList.remove("hidden");
  const name = window.FSTrackAndroid.pcName?.() || "your PC";
  $("app-mode").innerHTML = STANDALONE
    ? "Not connected to a PC. Connect to FSTrack on your PC to follow your flight live and see your logbook."
    : `Connected to FSTrack on <b>${esc(name)}</b>.`;
  $("app-connect").textContent = STANDALONE ? "Connect to your PC" : "Connect to another PC";
  $("app-connect").addEventListener("click", () => window.FSTrackAndroid.connectToPc());
  $("app-alone").classList.toggle("hidden", STANDALONE);
  $("app-alone").addEventListener("click", () => window.FSTrackAndroid.useWithoutPc());
  if (window.FSTrackAndroid.checkForUpdates) {  // apps from 0.10.2 on update themselves
    $("app-update-row").classList.remove("hidden");
    $("app-version").textContent = `v${window.FSTrackAndroid.appVersion()}`;
    $("app-update").addEventListener("click", () => window.FSTrackAndroid.checkForUpdates());
  }
}
let phoneTimer = null;
async function loadPhone() {
  clearTimeout(phoneTimer);
  if (IN_APP) return;
  let st;
  try {
    const r = await fetch("api/phone");
    if (!r.ok) return;  // not at the PC (e.g. a browser on the network): no pairing from here
    st = await r.json();
  } catch { return; }
  $("phone-section").classList.remove("hidden");
  $("phone-on").checked = st.enabled;
  $("phone-body").classList.toggle("hidden", !st.enabled);
  if (st.enabled) {
    $("phone-code").textContent = st.code ? `${st.code.slice(0, 3)} ${st.code.slice(3)}` : "––––––";
    $("phone-expiry").textContent = st.code_expires_in ? `valid for ${Math.ceil(st.code_expires_in / 60)} min` : "";
    $("phone-name").textContent = st.name;
    $("phone-addr").textContent = st.addresses.length ? `${st.addresses[0]}:${st.port}` : "this PC's address";
    const err = st.error || (!st.listening ? "Not listening for phones yet" : null);
    $("phone-error").textContent = err || "";
    $("phone-error").classList.toggle("hidden", !err);
    $("phone-devices").innerHTML = st.devices.length
      ? `<div class="muted small">Paired phones</div>` + st.devices.map((d) => `<div class="row between device">
          <span>${esc(d.name)} <small class="muted">since ${new Date(d.paired_at * 1000).toLocaleDateString()}</small></span>
          <button class="btn danger" data-unpair="${esc(d.id)}" type="button">Remove</button></div>`).join("")
      : `<div class="muted small">No phones paired yet.</div>`;
  }
  // Refresh while Settings is open: a phone pairing shows up, and the code rolls over.
  if (view === "settings") phoneTimer = setTimeout(loadPhone, 5000);
}
async function phoneCall(method, path, body) {
  const r = await fetch(path, { method, headers: { "Content-Type": "application/json" }, body: body && JSON.stringify(body) });
  if (!r.ok) showToast("Couldn't change phone settings");
  loadPhone();
}
$("phone-on").addEventListener("change", (e) => phoneCall("PUT", "api/phone", { enabled: e.target.checked }));
$("phone-newcode").addEventListener("click", () => phoneCall("POST", "api/phone/code"));
$("phone-devices").addEventListener("click", (e) => {
  const id = e.target.dataset?.unpair;
  if (id) phoneCall("DELETE", `api/phone/devices/${encodeURIComponent(id)}`);
});
$("set-datadir").addEventListener("click", () => window.pywebview.api.open_data_dir());

// ----------------------------------------------------------- flight plan
let currentPlan = null;
let loadedPlanId = null;
const planLayer = L.layerGroup().addTo(map);
const PLAN_COLOR = "#e879f9";
const STEP_COLOR = "#4ADE80";  // top of climb and descent: green, opposite magenta
const isStep = (f) => f.ident === "TOC" || f.ident === "TOD";

map.on("zoomend", () => map.getContainer().classList.toggle("hide-wpt", map.getZoom() < 7));
map.getContainer().classList.add("hide-wpt");

function drawRoute(fixes, layer, { labels }) {
  if (!fixes || fixes.length < 2) return;
  // Make longitudes continuous from the origin, so a route over the date line (KSLC-RJTT) goes the
  // short way across the Pacific instead of back across the whole map. When it runs off the edge of
  // the world, draw a second copy shifted by 360 so the far end shows up at its real place too.
  const pts = unwrapFrom(fixes.map((f) => [f.lat, f.lon]));
  for (const s of worldShifts(pts)) drawRouteCopy(fixes, shiftPts(pts, s), layer, labels);
}

function drawRouteCopy(fixes, pts, layer, labels) {
  // Top of climb and descent aren't waypoints: the line runs straight past them, each marked by
  // a green dot where it falls.
  L.polyline(pts.filter((_, i) => !isStep(fixes[i])), { color: PLAN_COLOR, weight: 3, opacity: 0.45, interactive: false }).addTo(layer);
  fixes.forEach((f, i) => {
    if (isStep(f)) {
      L.circleMarker(pts[i], { radius: 4.5, color: "#0b1220", weight: 1.5, fillColor: STEP_COLOR, fillOpacity: 1 })
        .bindTooltip(f.ident === "TOC" ? "T/C" : "T/D", labels
          ? { permanent: true, direction: "right", offset: [6, 0], className: "wpt-label step" } : {})
        .addTo(layer);
      return;
    }
    const end = i === 0 || i === fixes.length - 1;
    const m = L.circleMarker(pts[i], {
      radius: end ? 5 : 3.5, color: PLAN_COLOR, weight: 2, fillColor: "#0b1220", fillOpacity: 1,
    }).addTo(layer);
    const alt = f.alt_ft != null && !end ? ` · ${f.alt_ft >= 18000 ? "FL" + Math.round(f.alt_ft / 100) : fmtInt(f.alt_ft) + " ft"}` : "";
    m.bindTooltip(`${esc(f.ident)}${f.via && f.via !== "DCT" ? " via " + esc(f.via) : ""}${alt}`, labels
      ? { permanent: true, direction: "right", offset: [6, 0], className: "wpt-label" } : {});
  });
}

async function loadPlan(id) {
  loadedPlanId = id;
  planLayer.clearLayers();
  if (!id) {
    currentPlan = null;
    if (rescaleTrail()) drawTrail(false);
    if (view === "plan") renderPlanView(false);
    return;
  }
  const r = await fetch("api/plan");
  if (!r.ok || loadedPlanId !== id) return;
  currentPlan = await r.json();
  drawRoute(currentPlan.fixes, planLayer, { labels: true });
  if (rescaleTrail()) drawTrail(false);  // your line's colours go up to the plan's cruise altitude
  preloadDiagrams(currentPlan.origin?.icao, currentPlan.destination?.icao, currentPlan.alternate?.icao);
  if (view === "plan") renderPlanView(true);
}

$("sb-import").addEventListener("click", async () => {
  if (!settings.simbrief_user) await loadSettings();
  if (!settings.simbrief_user) {
    showToast("Add your SimBrief username or Pilot ID first");
    setView("settings");
    $("set-simbrief").focus();
    return;
  }
  const btn = $("sb-import");
  btn.disabled = true; btn.textContent = "Importing…";
  try {
    const r = await fetch("api/simbrief/import", { method: "POST" });
    const body = await r.json();
    if (!r.ok) { showToast(body.detail || "Import failed"); return; }
    showToast(`Imported ${body.callsign || ""} ${body.origin.icao} → ${body.destination.icao}`);
    await loadSettings();  // the weight unit may have been set from the plan
    await loadPlan(body.ofp_id);
  } catch {
    showToast("Couldn't reach FSTrack");
  } finally {
    btn.disabled = false; btn.textContent = "Import from SimBrief";
  }
});

$("plan-clear").addEventListener("click", async () => {
  if (!await askConfirm("Remove the loaded flight plan?", "Remove")) return;
  const r = await fetch("api/plan", { method: "DELETE" }).catch(() => null);
  if (!r?.ok) { showToast("Couldn't remove the flight plan"); return; }
  showToast("Flight plan removed");
  loadPlan(null);
});

$("sb-new").addEventListener("click", async () => {
  if (inDesktopApp()) {
    const { url } = await (await fetch("api/simbrief/dispatch")).json();
    openExternal(url);
    return;
  }
  // In a browser, open the tab first: browsers block pop-ups opened after an await.
  const w = window.open("about:blank", "_blank");
  const { url } = await (await fetch("api/simbrief/dispatch")).json();
  if (w) { w.opener = null; w.location = url; } else location.href = url;
});

function renderPlanView(fit) {
  const body = $("plan-body");
  const p = currentPlan;
  $("plan-clear").classList.toggle("hidden", !p);
  $("plan-mini").innerHTML = p ? `<b>${esc(p.origin.icao)} → ${esc(p.destination.icao)}</b>` : "";
  if (!p) {
    body.innerHTML = `<div class="empty"><b>No flight plan loaded</b>
      <p>${settings.simbrief_user
        ? "Plan your flight on SimBrief, then click <b>Import from SimBrief</b>."
        : "Add your SimBrief username or Pilot ID in Settings, then import your latest plan."}</p>
      ${settings.simbrief_user ? "" : `<button class="btn" id="go-settings">Open Settings</button>`}</div>`;
    $("go-settings")?.addEventListener("click", () => setView("settings"));
    return;
  }
  const fl = p.initial_alt_ft ? (p.initial_alt_ft >= 18000 ? `FL${Math.round(p.initial_alt_ft / 100)}` : `${fmtInt(p.initial_alt_ft)} ft`) : "—";
  const dist = p.route_distance_nm ?? p.fixes[p.fixes.length - 1]?.cum_nm;
  body.innerHTML = `
    <div class="plan-head">
      <div class="r">${esc(p.origin.icao)} → ${esc(p.destination.icao)}</div>
      <div class="muted">${[p.callsign, p.aircraft_icao && `${p.aircraft_icao}${p.aircraft_name ? ` (${p.aircraft_name})` : ""}`, p.registration]
        .filter(Boolean).map(esc).join(" · ")}</div>
    </div>
    ${p.route ? `<div class="routestr">${esc(p.route)}</div>` : ""}
    <dl class="kv">
      <div><dt>Cruise</dt><dd>${fl}</dd></div>
      <div><dt>Distance</dt><dd>${fmtInt(dist)} nm</dd></div>
      <div><dt>Cost index</dt><dd>${esc(p.cost_index ?? "—")}</dd></div>
      <div><dt>Block time</dt><dd>${fmtDur(p.est_block_s)}</dd></div>
      <div><dt>Air time</dt><dd>${fmtDur(p.est_air_s)}</dd></div>
      <div><dt>Sched out</dt><dd>${fmtTime(p.sched_out)}</dd></div>
      <div><dt>Block fuel</dt><dd>${fmtWeight(p.fuel_kg.block)}</dd></div>
      <div><dt>Trip fuel</dt><dd>${fmtWeight(p.fuel_kg.burn)}</dd></div>
      <div><dt>Reserve</dt><dd>${fmtWeight(p.fuel_kg.reserve)}</dd></div>
    </dl>
    <div class="actions">
      ${p.has_ofp ? `<button class="btn" id="plan-ofp">View OFP</button>` : ""}
      ${p.pdf_url ? `<a class="btn" href="${esc(p.pdf_url)}" target="_blank" rel="noopener">PDF briefing</a>` : ""}
    </div>
    <div id="apt-dep"></div>
    <div id="apt-arr"></div>
    ${p.alternate ? `<p class="muted">Alternate: <span class="mono">${esc(p.alternate.icao)}</span> ${esc(p.alternate.name || "")}</p>` : ""}`;
  $("plan-ofp")?.addEventListener("click", () => openOfp("api/plan/ofp"));
  airportCard("apt-dep", "Departure", p.origin);
  airportCard("apt-arr", "Arrival", p.destination);
  if (fit) {
    // The same continuous longitudes as the line, or a route over the date line shows the whole world.
    const b = L.latLngBounds(unwrapFrom(p.fixes.map((f) => [f.lat, f.lon])));
    if (b.isValid()) fitBeside(b, 0);  // on a phone the plan covers the map: ready for when it's closed
  }
}

const FREQ_ORDER = ["ATIS", "CLD", "DEL", "GND", "TWR", "APP", "DEP", "CTAF", "UNIC"];
async function airportCard(elId, label, ap) {
  const el = $(elId);
  let info = null;
  try { const r = await fetch(`api/airports/${encodeURIComponent(ap.icao)}`); if (r.ok) info = await r.json(); } catch {}
  if (!el.isConnected) return;
  const rwys = (info?.runways || []).map((r) => {
    const planned = ap.plan_rwy && (r.le === ap.plan_rwy || r.he === ap.plan_rwy);
    return `<tr class="${planned ? "planned" : ""}"><td>${esc(r.le)}/${esc(r.he)}</td><td>${fmtInt(r.length_ft)} ft</td>
      <td>${esc(r.surface)}</td><td>${r.lighted ? "Lit" : ""}</td></tr>`;
  }).join("");
  const rank = (t) => { const i = FREQ_ORDER.findIndex((k) => t.toUpperCase().startsWith(k)); return i < 0 ? 99 : i; };
  const freqs = (info?.freqs || []).slice().sort((a, b) => rank(a.type) - rank(b.type))
    .map((f) => `<tr><td>${esc(f.type)}</td><td class="mono">${f.mhz.toFixed(3)}</td><td>${esc(f.description)}</td></tr>`).join("");
  el.innerHTML = `<div class="apt">
    <div class="row between"><h3>${label}: ${esc(ap.icao)}</h3>${ap.plan_rwy ? `<span class="tag">RWY ${esc(ap.plan_rwy)}</span>` : ""}</div>
    <div class="muted">${esc(ap.name || info?.name || "")}${ap.elev_ft != null ? ` · elev ${fmtInt(ap.elev_ft)} ft` : ""}</div>
    ${ap.metar ? `<div class="metar">${esc(ap.metar)}</div>` : ""}
    ${rwys ? `<table><tr><th>Runway</th><th>Length</th><th>Surface</th><th></th></tr>${rwys}</table>` : ""}
    ${freqs ? `<table><tr><th>Freq</th><th>MHz</th><th></th></tr>${freqs}</table>` : ""}
    ${!info ? `<div class="muted">Runway and frequency data still loading or unavailable.</div>` : ""}
  </div>`;
}

// Minutes as "25 min" or "2h 05m".
function fmtMins(min) {
  min = Math.max(0, Math.round(min));
  return min >= 60 ? `${Math.floor(min / 60)}h ${pad(min % 60)}m` : `${min} min`;
}
// "in 25 min" until a time, or "" once it has passed.
const untilText = (ts) => (ts && ts - Date.now() / 1000 >= 30 ? `in ${fmtMins((ts - Date.now() / 1000) / 60)}` : "");

// Scheduled vs expected times for a SimBrief plan. Departure is off-block (out): the expected time
// is the scheduled one until it passes without the aircraft moving, then it slips with the clock;
// once off block it's the actual time. Arrival is on-block (in), worked out from how far the flight
// has got, at the plan's pace for the rest of it, plus the planned taxi in. Returns the arrival.
function renderSched(p, f, pr) {
  const show = !!(p && (p.sched_out || p.sched_in));
  $("sched-dep").classList.toggle("hidden", !show);
  $("sched-arr").classList.toggle("hidden", !show);
  if (!show) return null;
  const now = Date.now() / 1000;
  const air = p.est_air_s, block = p.est_block_s;
  const taxiIn = p.taxi_in_s ?? (block != null && air != null ? Math.max(0, block - air) / 2 : 0);

  let out = null, outActual = false;
  if (f.block_off) { out = f.block_off; outActual = true; }
  else if (!f.takeoff && p.sched_out) out = Math.max(p.sched_out, now);

  let inn = null;
  // In the air again after touching the runway (a touch-and-go, a skip on takeoff): not there yet.
  if (f.landing && f.phase !== "airborne") inn = f.landing + taxiIn;
  else if (f.takeoff && air != null) {
    const frac = pr?.total_nm > 0 ? pr.to_go_nm / pr.total_nm : null;
    inn = frac != null ? now + air * frac + taxiIn : f.takeoff + air + taxiIn;
  } else if (out != null && block != null) inn = out + block;

  // The expected (or actual) time, big, coloured by how early or late; the scheduled one struck
  // through beside it when they differ; and a line saying how long until, and by how much.
  const fill = (timeId, schedId, noteId, sched, exp, verb, done, clock = fmtTime) => {
    const min = sched && exp != null ? Math.round((exp - sched) / 60) : null;
    const cls = !min ? "ontime" : min < 0 ? "early" : min >= 15 ? "late very" : "late";
    $(timeId).textContent = exp != null ? clock(exp) : "—";
    $(timeId).className = `fc-time ${exp != null ? cls : ""}`;
    $(schedId).textContent = min ? clock(sched) : "";
    const by = min == null ? "" : min === 0 ? "on time" : `${fmtMins(Math.abs(min))} ${min < 0 ? "early" : "late"}`;
    let lead;
    if (done) lead = verb.done;
    else if (exp == null) lead = "";
    else lead = untilText(exp) ? `${verb.soon} ${untilText(exp)}` : verb.now;
    $(noteId).innerHTML = (lead ? `<div>${esc(lead)}</div>` : "") + (by ? `<div class="${cls}">${esc(by)}</div>` : "");
  };
  fill("s-etd", "s-std", "s-dep-d", p.sched_out, out, { soon: "Departs", now: "Departing", done: "Departed" }, outActual);
  // Arrival is in the destination's time, when the plan has its time zone, with your own under it.
  const tz = p.dest_utc_offset_h, there = tz == null ? fmtTime : (ts) => fmtTimeAt(ts, tz);
  fill("s-eta", "s-sta", "s-arr-d", p.sched_in, inn, { soon: "Arrives", now: "Arriving" }, false, there);
  const mine = inn != null ? fmtTime(inn) : "";
  $("s-eta-local").textContent = mine && mine !== there(inn) ? `Local time: ${mine}` : "";
  return inn;
}

function renderProgress(pr) {
  $("progress").classList.toggle("hidden", !pr);
  if (!pr) return;
  const when = (ts) => (ts ? ` · ${fmtTime(ts)}${untilText(ts) ? ` (${untilText(ts)})` : ""}` : "");
  $("p-next").textContent = `${pr.next.ident} · ${pr.next.dist_nm} nm${when(pr.next.eta)}`;
  $("p-dest").textContent = `${fmtInt(pr.to_go_nm)} nm${untilText(pr.dest_eta) ? ` · ${untilText(pr.dest_eta)}` : ""}`;
  $("p-tod-row").classList.toggle("hidden", pr.tod_nm == null);
  $("p-tod").textContent = pr.tod_nm != null ? `in ${fmtInt(pr.tod_nm)} nm` : "";
}

// The line between departure and arrival on the flight card, with the aircraft on it as far
// along as the flight has got (along the plan's route when there's one).
function renderTrackBar(f, pr, planned) {
  let frac = null;
  if (f.phase === "landed") frac = 1;
  else if (pr?.total_nm > 0) frac = 1 - pr.to_go_nm / pr.total_nm;
  else if (planned || f.phase === "taxi_out") frac = 0;
  $("fc-track").classList.toggle("hidden", frac == null);
  if (frac == null) return;
  const pct = `${(Math.max(0, Math.min(1, frac)) * 100).toFixed(1)}%`;
  $("fc-fill").style.width = pct;
  $("fc-plane").style.left = pct;
}

// UTC clock ("14:32Z"), in the sidebar and on the map: the time pilots and ATC work in.
function tickUtc() {
  const d = new Date();
  $("utc").textContent = $("mapchip-utc").textContent = `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}Z`;
}
tickUtc();
setInterval(tickUtc, 5000);

function planVsActual(f, plan) {
  const row = (label, planned, actual, fmt, tolerance) => {
    let diff = "";
    if (planned != null && actual != null) {
      const d = actual - planned;
      const cls = Math.abs(d) <= Math.abs(planned) * tolerance ? "diff-good" : "diff-bad";
      diff = `<span class="${cls}">${d >= 0 ? "+" : "−"}${fmt(Math.abs(d))}</span>`;
    }
    return `<tr><td>${label}</td><td>${planned != null ? fmt(planned) : "—"}</td><td>${actual != null ? fmt(actual) : "—"}</td><td>${diff}</td></tr>`;
  };
  const block = f.block_off && f.block_on ? f.block_on - f.block_off : null;
  const air = f.takeoff && f.landing ? f.landing - f.takeoff : null;
  const used = f.fuel_off_kg != null && f.fuel_on_kg != null ? f.fuel_off_kg - f.fuel_on_kg : null;
  const plannedUse = plan.fuel_kg.burn != null ? plan.fuel_kg.burn + (plan.fuel_kg.taxi || 0) : null;
  const planDist = plan.route_distance_nm ?? plan.fixes[plan.fixes.length - 1]?.cum_nm;
  const arrOk = !f.arr_ident || f.arr_ident === plan.destination.icao;
  return `<dt style="margin-top:10px">Plan vs actual</dt>
    <table class="pva"><tr><th></th><th>Plan</th><th>Actual</th><th>Diff</th></tr>
    ${row("Block time", plan.est_block_s, block, fmtDur, 0.1)}
    ${row("Air time", plan.est_air_s, air, fmtDur, 0.1)}
    ${row("Fuel used", plannedUse, used, fmtWeight, 0.05)}
    ${row("Distance", planDist, f.distance_nm, (v) => `${fmtInt(v)} nm`, 0.1)}
    <tr><td>Destination</td><td>${esc(plan.destination.icao)}</td><td>${esc(f.arr_ident || "—")}</td>
      <td>${arrOk ? "" : `<span class="diff-bad">diverted</span>`}</td></tr></table>`;
}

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

// --------------------------------------------------------------- OFP modal
function openOfp(url) {
  $("ofp-frame").src = url;
  $("ofp-modal").classList.remove("hidden");
}
function closeOfp() {
  $("ofp-modal").classList.add("hidden");
  $("ofp-frame").src = "about:blank";
}
$("ofp-close").addEventListener("click", closeOfp);
$("ofp-modal").addEventListener("click", (e) => { if (e.target === $("ofp-modal")) closeOfp(); });
document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeOfp(); });

// ------------------------------------------------------------ map status
const metersPerPx = () => (156543.03 * Math.cos((map.getCenter().lat * Math.PI) / 180)) / 2 ** map.getZoom();
const mapStatus = new Map();  // key -> message; shown bottom-left
function setMapStatus(key, msg) {
  if (msg) mapStatus.set(key, msg); else mapStatus.delete(key);
  $("map-status").textContent = [...mapStatus.values()].join(" · ");
  $("map-status").classList.toggle("hidden", !mapStatus.size);
}

// ---------------------------------------------------------------- weather
const radarGroup = L.layerGroup();
const metarLayer = L.layerGroup();
const sigmetLayer = L.layerGroup();
const wxRenderer = L.canvas({ padding: 0.3 });
let radarNote = "";  // what the radar layer is made of right now
let radarTime = null, radarTimer = null, sigmetTimer = null, metarTimer = null;
const FLT_CAT = { VFR: "#22c55e", MVFR: "#3b82f6", IFR: "#ef4444", LIFR: "#d946ef" };
const HAZARD_COLOR = { TURB: "#f97316", ICE: "#22d3ee", CONVECTIVE: "#ef4444", TS: "#ef4444", VA: "#a8a29e",
  "IFR": "#a78bfa", "MTN OBSCN": "#a78bfa", TC: "#ef4444", MTW: "#f97316" };

// Rain and snow for the whole world. Where weather radars reach: their picture, from RainViewer.
// Everywhere else (the oceans, much of the world): NOAA's forecast (see gfs.py), pictures of the globe, about
// 13 km a pixel, for the hours before and after now, blended and turned into map tiles here. Red is the echo a radar
// would show, green is 255 where it's snow.
// [dBZ, red, green, blue, opacity], after RainViewer's "Universal Blue".
const RAIN_COLORS = [[10, 136, 221, 238, 0], [15, 136, 221, 238, 0.7], [20, 0, 163, 224, 1], [25, 0, 119, 170, 1], [30, 0, 85, 136, 1], [34.9, 0, 71, 104, 1],
  [35, 255, 238, 0, 1], [40, 255, 170, 0, 1], [44.9, 255, 129, 0, 1], [45, 255, 68, 0, 1], [50, 193, 0, 0, 1], [54.9, 93, 0, 0, 1], [55, 255, 170, 255, 1], [65, 255, 78, 255, 1]];
const SNOW_COLORS = [[5, 191, 255, 255, 0], [10, 191, 255, 255, 0.7], [15, 159, 223, 255, 1], [20, 127, 191, 255, 1], [30, 79, 143, 255, 1], [40, 47, 111, 255, 1], [55, 0, 63, 255, 1]];
// The colour of each half dBZ from 0 to 80, as four bytes.
const wxColors = (stops) => {
  const out = new Uint8ClampedArray(161 * 4);
  for (let n = 0; n <= 160; n++) {
    const dbz = Math.max(stops[0][0], Math.min(stops[stops.length - 1][0], n / 2));
    const i = Math.max(1, stops.findIndex((c) => c[0] >= dbz)), a = stops[i - 1], b = stops[i], k = (dbz - a[0]) / (b[0] - a[0]);
    for (let c = 0; c < 4; c++) out[n * 4 + c] = (a[c + 1] + (b[c + 1] - a[c + 1]) * k) * (c === 3 ? 255 : 1);
  }
  return out;
};
const RAIN_LUT = wxColors(RAIN_COLORS), SNOW_LUT = wxColors(SNOW_COLORS);
const FORECAST_MIN_DBZ = 13.4;  // 0.25 mm an hour: drizzle lighter than that (models make a lot of it) is left out
const RadarLayer = L.GridLayer.extend({
  createTile(c) {
    const tile = document.createElement("canvas"), N = 256, M = N + 1, world = N * 2 ** c.z, { data, width: W, height: H, top, rows, low, step } = this.options.picture, reach = this.options.reach;
    tile.width = tile.height = M;  // a pixel of the next tile, for where they overlap (see sizeTile)
    const ctx = tile.getContext("2d"), img = ctx.createImageData(M, M), out = img.data;
    const cols = Array.from({ length: M }, (_, x) => {  // the grid's columns either side of each pixel
      const at = (((c.x * N + x + 0.5) / world) * W % W + W) % W, i = Math.floor(at);
      return [i * 4, ((i + 1) % W) * 4, at - i];
    });
    for (let y = 0; y < M; y++) {
      const lat = (Math.atan(Math.sinh(Math.PI * (1 - (2 * (c.y * N + y + 0.5)) / world))) * 180) / Math.PI;
      const at = (top - lat) / rows, j = Math.floor(at), fy = at - j;
      if (j < 0 || j >= H - 1) continue;
      const my = (c.y * N + y + 0.5) / world;
      const north = j * W * 4, south = north + W * 4;
      for (let x = 0; x < M; x++) {
        const [w, e, fx] = cols[x], blend = (ch) => (data[north + w + ch] * (1 - fx) + data[north + e + ch] * fx) * (1 - fy)
          + (data[south + w + ch] * (1 - fx) + data[south + e + ch] * fx) * fy;
        const dbz = blend(0) * step + low;
        if (dbz < FORECAST_MIN_DBZ) continue;
        const open = reach ? 1 - reachAt(reach, (c.x * N + x + 0.5) / world, my) : 1;  // how far outside the radars' reach
        if (open <= 0) continue;
        const lut = blend(1) >= 128 ? SNOW_LUT : RAIN_LUT, n = Math.min(160, Math.round(dbz * 2)) * 4, o = (y * M + x) * 4;
        out[o] = lut[n]; out[o + 1] = lut[n + 1]; out[o + 2] = lut[n + 2]; out[o + 3] = lut[n + 3] * open;
      }
    }
    ctx.putImageData(img, 0, 0);
    return tile;
  },
});
// Where weather radars reach, as one map of the world (16 of RainViewer's tiles, transparent where
// they do): about 20 km a pixel, finer than the forecast.
const REACH = 2048;
let radarReach = null;
async function loadRadarReach(host) {
  if (radarReach) return radarReach;
  const c = document.createElement("canvas");
  c.width = c.height = REACH;
  const ctx = c.getContext("2d", { willReadFrequently: true });
  await Promise.all(Array.from({ length: 16 }, async (_, i) => {
    const x = i % 4, y = i >> 2, img = new Image();
    img.crossOrigin = "anonymous";
    img.src = `${host}/v2/coverage/0/512/2/${x}/${y}/0/0_0.png`;
    await img.decode();
    ctx.drawImage(img, x * 512, y * 512, 512, 512);
  }));
  const px = ctx.getImageData(0, 0, REACH, REACH).data;
  return radarReach = Uint8Array.from({ length: REACH * REACH }, (_, i) => (px[i * 4 + 3] ? 0 : 1));
}
// 1 inside the radars' reach, 0 outside, in between over the edge. x and y: 0 to 1 across the map.
function reachAt(reach, x, y) {
  const u = x * REACH - 0.5, v = Math.max(0, Math.min(REACH - 1.001, y * REACH - 0.5)), i = Math.floor(u), j = Math.floor(v), fx = u - i, fy = v - j;
  const a = ((i % REACH) + REACH) % REACH, b = (a + 1) % REACH, n = j * REACH, s = n + REACH;
  return (reach[n + a] * (1 - fx) + reach[n + b] * fx) * (1 - fy) + (reach[s + a] * (1 - fx) + reach[s + b] * fx) * fy;
}
const radarFrames = new Map();  // time -> the picture's pixels
async function pixelsOf(png) {
  const img = new Image();
  img.src = `data:image/png;base64,${png}`;
  await img.decode();
  const c = document.createElement("canvas");
  c.width = img.width; c.height = img.height;
  const ctx = c.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(img, 0, 0);
  return smoothSnow(ctx.getImageData(0, 0, c.width, c.height));
}
// NOAA says where it's snow on a coarser grid, yes or no: drawn as it is, snow meets rain in a flight of
// stairs. This makes it the share of snow in what falls around each pixel, and the line runs where that's half.
function smoothSnow(px) {
  const { data, width: W, height: H } = px, R = 5;
  const sums = (inRow) => {  // over 2R+1 pixels of a row, which goes on around the globe
    const out = new Float32Array(W * H);
    for (let y = 0; y < H; y++) {
      const row = y * W;
      let sum = 0;
      for (let x = -R; x <= R; x++) sum += inRow(row + ((x + W) % W));
      for (let x = 0; x < W; x++) {
        out[row + x] = sum;
        sum += inRow(row + ((x + R + 1) % W)) - inRow(row + ((x - R + W) % W));
      }
    }
    return out;
  };
  const wet = sums((i) => (data[i * 4] ? 1 : 0)), snow = sums((i) => (data[i * 4] && data[i * 4 + 1] ? 1 : 0));
  for (let x = 0; x < W; x++) {  // and the same down each column
    let w = 0, s = 0;
    for (let y = 0; y < R; y++) { w += wet[y * W + x]; s += snow[y * W + x]; }
    for (let y = 0; y < H; y++) {
      if (y + R < H) { w += wet[(y + R) * W + x]; s += snow[(y + R) * W + x]; }
      if (y > R) { w -= wet[(y - R - 1) * W + x]; s -= snow[(y - R - 1) * W + x]; }
      data[(y * W + x) * 4 + 1] = w ? Math.round((255 * s) / w) : 0;
    }
  }
  return px;
}
// The weather at a time between two pictures, `k` of the way from a to b. Blended by how hard it
// rains, not by dBZ (a logarithm): halfway, a storm in one of them would otherwise all but vanish.
function blendFrames(a, b, k, low, step) {
  if (!b || k <= 0) return a;
  const out = new ImageData(a.width, a.height), p = a.data, q = b.data, o = out.data;
  const rain = Float64Array.from({ length: 256 }, (_, v) => 10 ** ((v * step + low) / 16));
  for (let i = 0; i < p.length; i += 4) {
    if (p[i] || q[i]) o[i] = Math.round((16 * Math.log10(rain[p[i]] * (1 - k) + rain[q[i]] * k) - low) / step);
    o[i + 1] = !q[i] ? p[i + 1] : !p[i] ? q[i + 1] : p[i + 1] * (1 - k) + q[i + 1] * k;
    o[i + 3] = 255;
  }
  return out;
}
async function refreshRadar() {
  if (!map.hasLayer(radarGroup)) return;
  if (!radarTime) setMapStatus("radar", "Loading the weather…");
  try {
    const r = await fetch(`api/wx/radar?have=${[...radarFrames.keys()].join()}`);
    if (!r.ok) throw new Error();
    const d = await r.json();
    for (const f of d.frames) if (f.png) radarFrames.set(f.time, await pixelsOf(f.png));
    for (const t of radarFrames.keys()) if (!d.frames.some((f) => f.time === t)) radarFrames.delete(t);
    const [a, b] = d.frames, k = b ? Math.max(0, Math.min(1, (d.now - a.time) / (b.time - a.time))) : 0;
    const px = a && blendFrames(radarFrames.get(a.time), b && radarFrames.get(b.time), k, d.low, d.step);
    // Without knowing where the radars reach, the two would be drawn over each other: the forecast then does alone.
    const reach = a && d.radar ? await loadRadarReach(d.radar.host).catch(() => null) : null;
    const stations = d.radar && (reach || !a);
    radarGroup.clearLayers();
    if (a) {
      new RadarLayer({ picture: { data: px.data, width: px.width, height: px.height, top: a.top, rows: a.step, low: d.low, step: d.step }, reach, opacity: 0.65, maxZoom: 19, zIndex: 4,
        attribution: 'Forecast: <a href="https://www.ncep.noaa.gov">NOAA</a> GFS' }).addTo(radarGroup);
    }
    if (stations) {
      // Free radar tiles stop at zoom 7; Leaflet scales them up beyond that.
      L.tileLayer(`${d.radar.host}${d.radar.path}/256/{z}/{x}/{y}/2/1_1.png`, {
        opacity: 0.65, maxNativeZoom: d.radar.max_zoom, maxZoom: 19, zIndex: 5,
        attribution: 'Radar &copy; <a href="https://www.rainviewer.com">RainViewer</a>',
      }).addTo(radarGroup);
    }
    radarTime = stations ? d.radar.time : b ? d.now : a.time;
    radarNote = !stations ? " · forecast" : a ? " · forecast where there's no radar" : "";
    setMapStatus("radar", null);
  } catch {
    setMapStatus("radar", "Weather radar unavailable");
  }
  renderLegend();
}

function windText(m) {
  if (m.wspd == null) return "";
  if (!m.wspd) return "calm";
  const dir = typeof m.wdir === "number" ? String(m.wdir).padStart(3, "0") : "VRB";
  return `${dir}° ${m.wspd}${m.wgst ? "G" + m.wgst : ""} kt`;
}

async function refreshMetars() {
  if (!map.hasLayer(metarLayer)) return;
  if (map.getZoom() < 5) {
    metarLayer.clearLayers();
    setMapStatus("metar", "Zoom in to see METARs");
    return;
  }
  const b = map.getBounds();
  const q = new URLSearchParams({ south: Math.max(-90, b.getSouth()), west: b.getWest(), north: Math.min(90, b.getNorth()), east: b.getEast() });
  try {
    const r = await fetch(`api/wx/metars?${q}`);
    if (!r.ok) throw new Error((await r.json()).detail);
    const rows = await r.json();
    metarLayer.clearLayers();
    for (const m of rows) {
      const color = FLT_CAT[m.fltCat] || "#94a3b8";
      L.circleMarker([m.lat, m.lon], { renderer: wxRenderer, radius: 5, color: "#0b1220", weight: 1, fillColor: color, fillOpacity: 0.95 })
        .bindTooltip(`<b>${esc(m.icaoId)}</b> <span style="color:${color}">${esc(m.fltCat || "")}</span>
          ${m.name ? `<br><small>${esc(m.name)}</small>` : ""}<br><span class="mono">${esc(m.rawOb)}</span>
          ${windText(m) ? `<br>Wind ${esc(windText(m))}` : ""}`, { className: "metar-tip" })
        .addTo(metarLayer);
    }
    setMapStatus("metar", null);
  } catch (e) {
    setMapStatus("metar", e.message || "METARs unavailable");
  }
}

async function refreshSigmets() {
  if (!map.hasLayer(sigmetLayer)) return;
  try {
    const r = await fetch("api/wx/sigmets");
    if (!r.ok) throw new Error();
    const fc = await r.json();
    sigmetLayer.clearLayers();
    L.geoJSON(fc, {
      style: (f) => {
        const c = HAZARD_COLOR[f.properties.hazard] || "#facc15";
        return { color: c, weight: 1.5, fillColor: c, fillOpacity: 0.12, dashArray: f.properties.type === "AIRMET" ? "4 4" : null };
      },
      onEachFeature: (f, layer) => {
        const p = f.properties;
        const alt = p.base_ft != null || p.top_ft != null ? `${p.base_ft ? fmtInt(p.base_ft) : "SFC"}–${p.top_ft ? fmtInt(p.top_ft) : "?"} ft` : "";
        layer.bindPopup(`<b>${esc(p.type)} ${esc(p.hazard)}</b> ${esc(p.qualifier)}<br><small>${esc(p.fir)} ${alt}<br>
          Valid ${esc((p.from || "").slice(11, 16))}–${esc((p.to || "").slice(11, 16))}Z</small>
          <pre class="sigmet-raw">${esc(p.raw)}</pre>`, { maxWidth: 420 });
      },
    }).addTo(sigmetLayer);
    setMapStatus("sigmet", null);
  } catch {
    setMapStatus("sigmet", "SIGMETs unavailable");
  }
}

function renderLegend() {
  const parts = [];
  if (map.hasLayer(radarGroup) && radarTime) parts.push(`<div>${radarNote === " · forecast" ? "Weather" : "Radar"} ${fmtTime(radarTime)}${radarNote}</div>`);
  if (map.hasLayer(metarLayer)) {
    parts.push(`<div class="cats">${Object.entries(FLT_CAT).map(([k, c]) => `<span><i style="background:${c}"></i>${k}</span>`).join("")}</div>`);
  }
  if (trafficSel?.fixedLine) {  // the selected aircraft's colours, from its lowest point to its highest
    const { floor, top } = trafficSel.scale;
    const stops = Array.from({ length: 9 }, (_, i) => logColor(i / 8)).join(",");
    parts.push(`<div class="altkey"><span>${altText(floor)}</span><b style="background:linear-gradient(90deg,${stops})"></b><span>${altText(top)}</span></div>`);
  }
  $("wx-legend").innerHTML = parts.join("");
  $("wx-legend").classList.toggle("hidden", !parts.length);
}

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
map.on("click", (e) => {
  const h = view === "map" ? trafficCanvas.nearest(e.layerPoint) : null;
  if (!h) { closeTrafficCard(); closeAirport(); return; }
  trafficSel = { id: h.a.id, kind: h.style.kind, color: h.style.color };
  $("tc-plan").classList.add("hidden");
  fillTrafficCard(h.a, trafficSel);
  $("trafficcard").classList.remove("hidden");
  $("trafficcard").scrollTop = 0;
  drawSelectedRoute(h.a);
});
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
  if (!sel) return;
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

// ------------------------------------------------------------- VATSIM ATC
// Online controllers drawn as the airspace they work (FIR/sector, TRACON) or as a badge on
// their airport (delivery, ground, tower, ATIS). Matching is done by the FSTrack server.
const atcLayer = L.layerGroup([], {
  attribution: `${VATSIM_ATTR} | Boundaries: <a href="https://github.com/vatsimnetwork/vatspy-data-project">VATSpy</a>,
    <a href="https://github.com/vatsimnetwork/simaware-tracon-project">SimAware TRACON</a> (CC BY-SA 4.0)`,
});
const ATC_STYLE = {
  fir: { color: "#2dd4bf", weight: 1.5, fillColor: "#2dd4bf", fillOpacity: 0.06 },
  tracon: { color: "#818cf8", weight: 1.5, fillColor: "#818cf8", fillOpacity: 0.12 },
};
const ATC_LETTERS = [["DEL", "C"], ["GND", "G"], ["TWR", "T"], ["ATIS", "A"]];
let atcTimer = null;

function onlineFor(since) {
  const t = Date.parse(since);
  return Number.isFinite(t) ? fmtDur((Date.now() - t) / 1000) : "";
}
function atcPopup(title, controllers) {
  const rows = controllers.map((c) => {
    const head = `<b>${esc(c.callsign)}</b> <span class="mono">${esc(c.frequency)}</span>`
      + `${c.atis_code ? ` <span class="tag">${esc(c.atis_code)}</span>` : ""}`
      + `<span class="muted"> · ${esc(c.facility)}${c.online_since ? ` · ${onlineFor(c.online_since)}` : ""}</span>`;
    const who = c.name && c.facility !== "ATIS" ? `<div class="atc-name">${esc(c.name)}</div>` : "";
    return `<div class="atc-row">${head}${who}${c.info ? `<pre class="atc-info">${esc(c.info)}</pre>` : ""}</div>`;
  }).join("");
  return `<div class="atc-pop"><div class="atc-title">${esc(title)}</div>${rows}</div>`;
}
// Centre labels sit on the FIR's label point; approach labels sit on the top edge of their area,
// so they don't cover the airport badges in the middle of it.
function atcAreaLabel(latlng, kind, controllers, onEdge = false) {
  const text = controllers.map((c) => `${esc(c.callsign)} <span>${esc(c.frequency)}</span>`).join("<br>");
  return L.marker(latlng, {
    icon: L.divIcon({ className: "", html: `<div class="atc-label ${kind}${onEdge ? " edge" : ""}">${text}</div>`, iconSize: null }),
    keyboard: false,
  });
}
function atcBadge(ap) {
  const has = new Set(ap.controllers.map((c) => c.facility));
  const letters = ATC_LETTERS.filter(([f]) => has.has(f)).map(([f, l]) => `<i class="atc-${f.toLowerCase()}">${l}</i>`).join("");
  return L.marker([ap.lat, ap.lon], {
    icon: L.divIcon({ className: "", html: `<div class="atc-badge"><b>${esc(ap.icao)}</b>${letters}</div>`, iconSize: null }),
    keyboard: false,
  }).bindPopup(atcPopup(`${ap.icao} ${ap.name}`, ap.controllers), { maxWidth: 420 });
}

async function refreshAtc() {
  if (!map.hasLayer(atcLayer)) return;
  try {
    const r = await fetch("api/vatsim/atc");
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).detail);
    const d = await r.json();
    if (!map.hasLayer(atcLayer)) return;  // switched off while loading
    atcLayer.clearLayers();
    L.geoJSON(d.areas, {
      style: (f) => ATC_STYLE[f.properties.kind],
      onEachFeature: (f, layer) => {
        const p = f.properties;
        layer.bindPopup(atcPopup(p.name || p.id, p.controllers), { maxWidth: 420 });
        const b = layer.getBounds();
        const onEdge = p.kind === "tracon";
        const at = onEdge ? L.latLng(b.getNorth(), b.getCenter().lng) : p.label ? L.latLng(p.label) : b.getCenter();
        atcAreaLabel(at, p.kind, p.controllers, onEdge).bindPopup(atcPopup(p.name || p.id, p.controllers), { maxWidth: 420 }).addTo(atcLayer);
      },
    }).addTo(atcLayer);
    for (const c of d.circles) {
      const title = `${c.icao} ${c.name} (no published boundary)`;
      L.circle([c.lat, c.lon], { ...ATC_STYLE.tracon, radius: c.radius_nm * 1852, dashArray: "6 5" })
        .bindPopup(atcPopup(title, c.controllers), { maxWidth: 420 }).addTo(atcLayer);
      const top = L.latLng(c.lat + c.radius_nm / 60, c.lon);  // 1 degree of latitude = 60 nm
      atcAreaLabel(top, "tracon", c.controllers.filter((x) => x.facility === "APP"), true)
        .bindPopup(atcPopup(title, c.controllers), { maxWidth: 420 }).addTo(atcLayer);
    }
    for (const ap of d.airports) atcBadge(ap).addTo(atcLayer);
    setMapStatus("atc", null);
  } catch (e) {
    setMapStatus("atc", `VATSIM ATC unavailable${e.message ? `: ${e.message}` : ""}`);
  }
}

map.on("overlayadd overlayremove", (e) => {
  if (e.layer !== atcLayer) return;
  clearInterval(atcTimer);
  atcLayer.clearLayers();
  if (e.type === "overlayadd") { refreshAtc(); atcTimer = setInterval(refreshAtc, 30e3); } else setMapStatus("atc", null);
});
// Day and night: the map darkens from sunset (the sun's upper edge on the horizon) through twilight
// to full night, where the sun is 18° down and the sky gets no light from it any more. Worked out
// here from the time (UTC), and drawn again every few seconds as the Earth turns.
const SUNSET_DEG = -0.833, NIGHT_DEG = -18;
// Where the sun is straight overhead, in degrees (within about 0.01°).
function subsolar(ms) {
  const r = Math.PI / 180, n = ms / 864e5 - 10957.5;  // days since 1 January 2000, 12:00 UTC
  const g = (357.528 + 0.9856003 * n) * r, tilt = (23.439 - 4e-7 * n) * r;
  const l = (280.46 + 0.9856474 * n + 1.915 * Math.sin(g) + 0.02 * Math.sin(2 * g)) * r;
  const ra = Math.atan2(Math.cos(tilt) * Math.sin(l), Math.cos(l)) / r;
  const lon = ra - (280.46061837 + 360.98564736629 * n);  // less how far the Earth has turned
  return { lat: Math.asin(Math.sin(tilt) * Math.sin(l)) / r, lon: ((((lon + 180) % 360) + 360) % 360) - 180 };
}
// One small canvas over the view and some way around it, stretched (and so smoothed) by the browser.
const NightLayer = L.Layer.extend({
  options: { pane: "tilePane" },
  onAdd() {
    this._el = L.DomUtil.create("canvas", "night leaflet-zoom-animated", this.getPane());
    this._draw();
    this._timer = setInterval(() => { if (!this._map._animatingZoom) this._draw(); }, 10e3);
  },
  onRemove() {
    clearInterval(this._timer);
    this._el.remove();
  },
  getEvents() {
    return { viewreset: this._draw, zoom: this._draw, resize: this._draw, move: this._moved, moveend: this._moved, zoomanim: this._zoomTo };
  },
  _moved() {  // still inside what's drawn: nothing to do
    const v = this._map.getPixelBounds(), h = this._map.getPixelWorldBounds().max.y, a = this._area;
    if (!a || this._zoom !== this._map.getZoom() || v.min.x < a.min.x || v.max.x > a.max.x
      || Math.max(0, v.min.y) < a.min.y || Math.min(h, v.max.y) > a.max.y) this._draw();
  },
  _zoomTo(e) {
    if (!this._area) return;
    const at = this._map._latLngToNewLayerPoint(this._corner, e.zoom, e.center);
    L.DomUtil.setTransform(this._el, at, this._map.getZoomScale(e.zoom, this._zoom));
  },
  _draw() {
    const m = this._map, v = m.getPixelBounds(), size = v.getSize(), world = m.getPixelWorldBounds().max.y;
    const CELL = 4, N = 1024;
    const x0 = Math.floor(v.min.x - size.x / 2), y0 = Math.floor(Math.max(0, v.min.y - size.y / 2));
    const w = Math.ceil((size.x * 2) / CELL), h = Math.ceil((Math.min(world, v.max.y + size.y / 2) - y0) / CELL);
    this._zoom = m.getZoom();
    this._area = h > 0 ? L.bounds([x0, y0], [x0 + w * CELL, y0 + h * CELL]) : null;
    this._el.style.display = h > 0 ? "" : "none";
    if (h <= 0) return;
    this._corner = m.unproject([x0, y0]);
    this._el.width = w; this._el.height = h;
    this._el.style.width = `${w * CELL}px`; this._el.style.height = `${h * CELL}px`;
    L.DomUtil.setTransform(this._el, L.point(x0, y0).subtract(m.getPixelOrigin()), 1);

    // Close in it's lighter, so taxiways and stands can still be made out at night.
    const most = 255 * (0.72 - 0.32 * Math.max(0, Math.min(1, (this._zoom - 9) / 4)));
    const r = Math.PI / 180, lo = Math.sin(NIGHT_DEG * r), hi = Math.sin(SUNSET_DEG * r);
    const dark = Uint8Array.from({ length: N + 1 }, (_, i) => {  // by the sine of the sun's height
      const deg = Math.asin(lo + ((hi - lo) * i) / N) / r;
      return Math.round((most * (SUNSET_DEG - deg)) / (SUNSET_DEG - NIGHT_DEG));
    });
    const sun = subsolar(Date.now()), sinD = Math.sin(sun.lat * r), cosD = Math.cos(sun.lat * r);
    const cosH = Float64Array.from({ length: w }, (_, x) => Math.cos((((x0 + (x + 0.5) * CELL) / world) * 360 - 180 - sun.lon) * r));
    const ctx = this._el.getContext("2d"), img = ctx.createImageData(w, h), px = new Uint32Array(img.data.buffer);
    for (let y = 0; y < h; y++) {
      const my = Math.PI * (1 - (2 * (y0 + (y + 0.5) * CELL)) / world);  // Mercator: sin and cos of the latitude
      const a = Math.tanh(my) * sinD, b = cosD / Math.cosh(my);
      for (let x = 0, i = y * w; x < w; x++, i++) {
        const k = (a + b * cosH[x] - lo) / (hi - lo);
        if (k < 1) px[i] = (dark[k > 0 ? Math.round(k * N) : 0] << 24) | 0x140602;  // ABGR: a very dark blue
      }
    }
    ctx.putImageData(img, 0, 0);
  },
});
const nightLayer = new NightLayer();

addOverlay(atcLayer, "VATSIM ATC", false);
addOverlay(nightLayer, "Day and night", false);
addOverlay(radarGroup, "Weather radar", false);
addOverlay(metarLayer, "METARs (flight category)", false);
addOverlay(sigmetLayer, "SIGMETs / AIRMETs", false);

onMapMoved(refreshMetars, 1500);
map.on("overlayadd overlayremove", (e) => {
  const on = e.type === "overlayadd";
  if (e.layer === radarGroup) {
    clearInterval(radarTimer);
    if (on) { refreshRadar(); radarTimer = setInterval(refreshRadar, 5 * 60e3); } else setMapStatus("radar", null);
  } else if (e.layer === metarLayer) {
    clearInterval(metarTimer);
    if (on) { refreshMetars(); metarTimer = setInterval(refreshMetars, 5 * 60e3); } else setMapStatus("metar", null);
  } else if (e.layer === sigmetLayer) {
    clearInterval(sigmetTimer);
    if (on) { refreshSigmets(); sigmetTimer = setInterval(refreshSigmets, 10 * 60e3); } else setMapStatus("sigmet", null);
  } else if (e.layer === runwayLayer && on) {
    refreshRunways();
  } else if (e.layer === diagramLayer) {
    if (on) refreshDiagrams(); else setMapStatus("diagram", null);
  }
  renderLegend();
});

// -------------------------------------------------------- airport diagrams
map.createPane("diagram").style.zIndex = 350;  // under the route, runways and markers
const diagramRenderer = L.canvas({ pane: "diagram", padding: 0.3 });
const diagramLayer = L.layerGroup([], {
  attribution: 'Diagrams: <a href="https://openfreemap.org">OpenFreeMap</a> &copy; <a href="https://www.openmaptiles.org/">OpenMapTiles</a>',
});
const diagrams = new Map();  // ident -> "loading" | "failed" | built layers
const DIAGRAM_MIN_ZOOM = 13;

function lineMidpoint(coords) {
  const pts = coords.map(([lon, lat]) => L.latLng(lat, lon));
  let total = 0;
  for (let i = 1; i < pts.length; i++) total += pts[i - 1].distanceTo(pts[i]);
  let walked = 0;
  for (let i = 1; i < pts.length; i++) {
    const d = pts[i - 1].distanceTo(pts[i]);
    if (walked + d >= total / 2) {
      const t = d ? (total / 2 - walked) / d : 0;
      return L.latLng(pts[i - 1].lat + t * (pts[i].lat - pts[i - 1].lat), pts[i - 1].lng + t * (pts[i].lng - pts[i - 1].lng));
    }
    walked += d;
  }
  return pts[0];
}

function label(latlng, text, cls) {
  return L.marker(latlng, { interactive: false, keyboard: false,
    icon: L.divIcon({ className: "diag-label", html: `<span class="${cls}">${esc(text)}</span>`, iconSize: null }) });
}

function buildDiagram(gj) {
  const feats = gj.features;
  const of = (pred) => ({ type: "FeatureCollection", features: feats.filter(pred) });
  const isLine = (f) => f.geometry.type === "LineString";
  const kind = (...k) => (f) => k.includes(f.properties.kind);

  const surfaces = L.geoJSON(of((f) => !isLine(f) && f.geometry.type !== "Point"), {
    renderer: diagramRenderer, interactive: false,
    style: (f) => (f.properties.kind === "apron"
      ? { stroke: false, fillColor: "#475569", fillOpacity: 0.45 }
      : { color: "#94a3b8", weight: 1, fillColor: "#64748b", fillOpacity: 0.65 }),
  });
  const pavement = L.geoJSON(of((f) => isLine(f) && kind("taxiway", "taxilane")(f)), { renderer: diagramRenderer, interactive: false });
  const centerlines = L.geoJSON(of((f) => isLine(f) && kind("taxiway", "taxilane", "parking_position")(f)), { renderer: diagramRenderer, interactive: false });
  const holds = L.geoJSON(of(kind("holding_position")), {
    renderer: diagramRenderer, interactive: false,
    style: { color: "#ef4444", weight: 3 },
    pointToLayer: (f, ll) => L.circleMarker(ll, { renderer: diagramRenderer, radius: 1.8, color: "#ef4444", weight: 1, fillOpacity: 0.9 }),
  });
  const stands = L.geoJSON(of((f) => f.geometry.type === "Point" && kind("gate", "parking_position", "helipad")(f)), {
    pointToLayer: (f, ll) => L.circleMarker(ll, {
      renderer: diagramRenderer, radius: 3, weight: 1, color: "#0b1220", fillOpacity: 1,
      fillColor: f.properties.kind === "gate" ? "#38bdf8" : "#a78bfa",
    }).bindTooltip(esc(f.properties.ref || f.properties.name || f.properties.kind)),
  });

  // Labels: one taxiway sign per name per ~300 m; gate/stand numbers without duplicates.
  const twyLabels = L.layerGroup(), standLabels = L.layerGroup(), termLabels = L.layerGroup();
  const placed = [];
  for (const f of feats) {
    const p = f.properties;
    if (isLine(f) && kind("taxiway", "taxilane")(f) && p.ref) {
      const at = lineMidpoint(f.geometry.coordinates);
      if (placed.some(([t, ll]) => t === p.ref && ll.distanceTo(at) < 300)) continue;
      placed.push([p.ref, at]);
      label(at, p.ref, "twy-sign").addTo(twyLabels);
    }
  }
  const standText = [];
  for (const f of feats.filter((x) => x.geometry.type === "Point")) {
    const p = f.properties;
    const text = p.ref || p.name;
    if (!text || !kind("gate", "parking_position")(f)) continue;
    const at = L.latLng(f.geometry.coordinates[1], f.geometry.coordinates[0]);
    if (standText.some(([t, ll]) => t === text && ll.distanceTo(at) < 80)) continue;
    standText.push([text, at]);
    label(at, text, p.kind === "gate" ? "gate-label" : "stand-label").addTo(standLabels);
  }
  for (const f of feats) {
    if (f.properties.kind === "terminal" && f.properties.name) {
      const center = L.geoJSON(f).getBounds().getCenter();
      label(center, f.properties.name, "term-label").addTo(termLabels);
    }
  }
  return { surfaces, pavement, centerlines, holds, stands, twyLabels, standLabels, termLabels };
}

function styleDiagram(d) {
  const mpp = metersPerPx();
  d.pavement.setStyle((f) => ({
    color: "#334155", opacity: 0.9, lineCap: "round", lineJoin: "round",
    weight: Math.max(3, (f.properties.width || (f.properties.kind === "taxilane" ? 12 : 23)) / mpp),
  }));
  d.centerlines.setStyle((f) => ({
    color: "#facc15", opacity: f.properties.kind === "parking_position" ? 0.6 : 0.95,
    weight: f.properties.kind === "taxiway" ? 1.5 : 1, dashArray: f.properties.kind === "parking_position" ? "3 3" : null,
  }));
}

// Rebuilding a big airport means thousands of shapes and hundreds of labels, so the layer is
// only rebuilt when the airports or the detail level change, and restyled when the zoom does,
// not after every pan.
let diagramShownKey = "", diagramStyledZoom = null;
function showDiagrams(idents) {
  const z = map.getZoom();
  const ready = idents.filter((id) => typeof diagrams.get(id) === "object");
  const key = `${ready.join(",")}|${z >= 16 ? 2 : z >= 15 ? 1 : 0}`;
  if (key !== diagramShownKey) {
    diagramShownKey = key;
    diagramStyledZoom = null;
    diagramLayer.clearLayers();
    for (const id of ready) {
      const d = diagrams.get(id);
      for (const l of [d.surfaces, d.pavement, d.centerlines]) diagramLayer.addLayer(l);
      if (z >= 15) diagramLayer.addLayer(d.holds).addLayer(d.stands).addLayer(d.twyLabels);
      if (z >= 16) diagramLayer.addLayer(d.standLabels).addLayer(d.termLabels);
    }
  }
  if (z !== diagramStyledZoom) {  // taxiway widths are in metres, so they change with zoom
    diagramStyledZoom = z;
    for (const id of ready) styleDiagram(diagrams.get(id));
  }
}
function clearDiagrams() {
  diagramLayer.clearLayers();
  diagramShownKey = "";
}

// Fetch one airport's diagram. A "basic" one (from map tiles) is checked again later: by
// then FSTrack may have the full one, with hold-short lines and stands, from Overpass.
const DIAGRAM_RECHECK_MS = 2 * 60e3;
function loadDiagram(id) {
  const previous = diagrams.get(id);
  if (typeof previous !== "object") diagrams.set(id, "loading");
  else previous.checking = true;
  return fetch(`api/airports/${encodeURIComponent(id)}/diagram`)
    .then(async (r) => {
      if (!r.ok) throw new Error((await r.json()).detail);
      const gj = await r.json();
      if (typeof previous === "object" && gj.detail === "basic") {  // still basic: keep what's drawn
        previous.checking = false;
        previous.loadedAt = Date.now();
        return;
      }
      diagrams.set(id, Object.assign(buildDiagram(gj), { detail: gj.detail, loadedAt: Date.now() }));
      diagramShownKey = "";  // redraw with the new data
    })
    .catch(() => {
      if (typeof previous === "object") { previous.checking = false; previous.loadedAt = Date.now(); return; }
      diagrams.set(id, "failed");
      setTimeout(() => diagrams.delete(id), 3 * 60e3);  // allow a retry later
      setMapStatus("diagram", `${id} diagram unavailable`);
      setTimeout(() => setMapStatus("diagram", null), 5000);
    });
}

async function refreshDiagrams() {
  if (!map.hasLayer(diagramLayer) || map.getZoom() < DIAGRAM_MIN_ZOOM) {
    clearDiagrams();
    setMapStatus("diagram", null);
    return;
  }
  const b = map.getBounds().pad(0.3);
  const q = new URLSearchParams({ south: b.getSouth(), west: b.getWest(), north: b.getNorth(), east: b.getEast() });
  let near = [];
  try { near = await (await fetch(`api/diagrams?${q}`)).json(); } catch { return; }
  const idents = near.map((a) => a.ident);
  showDiagrams(idents);
  for (const id of idents) {
    const d = diagrams.get(id);
    const recheck = typeof d === "object" && d.detail === "basic" && !d.checking && Date.now() - d.loadedAt > DIAGRAM_RECHECK_MS;
    if (d && !recheck) continue;
    if (!d) setMapStatus("diagram", `Loading ${id} airport diagram…`);
    loadDiagram(id).finally(() => {
      if (![...diagrams.values()].includes("loading")) setMapStatus("diagram", null);
      refreshDiagrams();
    });
  }
}
// Diagrams for the flight plan's airports are fetched ahead, so they're ready on arrival.
function preloadDiagrams(...idents) {
  for (const id of idents) if (id) fetch(`api/airports/${encodeURIComponent(id)}/diagram`).catch(() => {});
}
addOverlay(diagramLayer, "Airport diagrams", true);
onMapMoved(refreshDiagrams, 500);

// Overlays switched on in a previous session were added before their handlers existed: start them now.
for (const layer of [radarGroup, metarLayer, sigmetLayer, vatsimLayer, atcLayer]) {
  if (map.hasLayer(layer)) map.fire("overlayadd", { layer, name: "" });
}

// ------------------------------------------------------------ desktop app
// In FSTrack's own window (pywebview) and in the Android app, web links open in the normal browser.
const inDesktopApp = () => !!(window.pywebview?.api?.open_url || window.FSTrackAndroid);
function openExternal(url) {
  if (window.pywebview?.api?.open_url) window.pywebview.api.open_url(url);
  else if (window.FSTrackAndroid) window.FSTrackAndroid.openUrl(url);
  else window.open(url, "_blank", "noopener");
}
document.addEventListener("click", (e) => {
  const a = e.target instanceof Element ? e.target.closest("a[href]") : null;
  if (!a || !inDesktopApp()) return;
  const url = new URL(a.getAttribute("href"), location.href);
  if (url.origin !== location.origin) { e.preventDefault(); openExternal(url.href); }
});
window.addEventListener("pywebviewready", () => {
  document.body.classList.add("desktop-app");
  $("set-datadir").classList.remove("hidden");
});

// ------------------------------------------------------------ appearance
// The accent colour (Settings): kept on this device, applied by a script in the page's head.
const ACCENT_KEY = "fstrack.accent";
function markAccent() {
  const cur = (localStorage.getItem(ACCENT_KEY) || "#5CC8F0").toUpperCase();
  document.querySelectorAll("#accent-pick button").forEach((b) => b.setAttribute("aria-checked", String(b.dataset.accent === cur)));
}
$("accent-pick").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-accent]");
  if (!b) return;
  localStorage.setItem(ACCENT_KEY, b.dataset.accent);
  document.documentElement.style.setProperty("--accent", b.dataset.accent);
  markAccent();
  renderPages(true);
});
markAccent();

// The page last open (a phone starts on the map; without a PC only the map, plan and settings work).
{
  const saved = localStorage.getItem(PAGE_KEY);
  const allowed = STANDALONE ? ["map", "plan", "settings"] : VIEWS.filter((v) => v !== "logflight");
  setView(allowed.includes(saved) ? saved : STANDALONE || IN_APP ? "map" : "dashboard");
}

pollSI();  // the ATC tab, if it's running
loadSettings();
if (STANDALONE) {
  // No live feed: ask the phone now and then (it reports no sim, plus any SimBrief plan).
  const tick = async () => { try { render(await (await fetch("api/status")).json()); } catch { /* retry */ } };
  tick();
  setInterval(tick, 5000);
} else connect();
