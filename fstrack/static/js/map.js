// The map itself, its layers and overlays, and the status line at the bottom left.
"use strict";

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
// Leaflet moves the map to the new zoom as soon as a zoom starts (wheel, buttons, pinch), then animates the
// picture there. Anything redrawn meanwhile is placed for the new zoom inside layers still scaled for the old
// one, and sits out of place until the zoom ends. So the aircraft, their lines and traffic hold still while
// it runs, and are drawn again as it ends (Leaflet redraws its layers then anyway).
let mapZooming = false;
map.on("zoomstart", () => { mapZooming = true; });
map.on("zoomend", () => { mapZooming = false; });
// Resolves at once, or when the zoom under way ends: for drawing that comes back from waiting on something.
const zoomSettled = () => (mapZooming ? new Promise((done) => map.once("zoomend", done)) : Promise.resolve());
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
// The dark map is the standard OpenStreetMap map with its colours inverted, toned to the app's slate blue. Each
// tile is darkened once, when it arrives. A CSS filter over the map looks the same, but the browser works it
// out again for the whole screen on every frame, which halved the frame rate on PCs without a fast graphics chip.
const DARKEN = "invert(1) grayscale(1) brightness(0.8) contrast(1.08) sepia(0.35) hue-rotate(170deg) saturate(1.6)";
// Tiles come in bunches: only a few are darkened per frame, so that doesn't make the map stutter.
const toDarken = [];
function darkenSome() {
  const start = performance.now();
  for (let n = 0; n < 3 && toDarken.length && performance.now() - start < 5; n++) toDarken.shift()();
  if (toDarken.length) requestAnimationFrame(darkenSome);
}
function darkenSoon(draw) {
  if (toDarken.push(draw) === 1) requestAnimationFrame(darkenSome);
}
const DarkTiles = L.TileLayer.extend({
  initialize(url, options) {
    L.TileLayer.prototype.initialize.call(this, url, options);
    this.on("tileunload tileabort", (e) => e.tile.drop());
  },
  // A canvas that Leaflet can treat as the <img> it expects: `complete` tells it not to throw away the
  // loaded tiles when zooming, as they're shown until the new ones are there.
  createTile(coords, done) {
    const tile = document.createElement("canvas"), img = new Image(), { x, y } = this.getTileSize();
    tile.width = x;
    tile.height = y;
    tile.className = "dark-tile";
    tile.complete = false;
    let dropped = false;
    tile.drop = () => { dropped = true; img.onload = img.onerror = null; if (!tile.complete) img.src = ""; };  // stops the download
    const draw = () => {
      if (dropped) return;
      const ctx = tile.getContext("2d");
      ctx.filter = DARKEN;
      ctx.drawImage(img, 0, 0, x, y);
      tile.complete = true;
      done(null, tile);
    };
    const failed = (e) => { if (!dropped) { tile.complete = true; done(e, tile); } };
    img.onload = () => img.decode().then(() => darkenSoon(draw), failed);  // unpacked beforehand, not while drawing
    img.onerror = failed;
    img.src = this.getTileUrl(coords);
    return tile;
  },
});
// Browsers that can't draw with a filter (older Safari) get it over the whole map after all.
const CAN_DARKEN = "filter" in CanvasRenderingContext2D.prototype;
const darkMap = (url, options) => (CAN_DARKEN ? new DarkTiles(url, options)
  : L.tileLayer(url, options).on("add", (e) => { e.target.getContainer().style.filter = DARKEN; }));

// All base maps are free and need no API key.
const OSM_ATTR = '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors';
const baseLayers = {
  Dark: darkMap("https://tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 19, attribution: OSM_ATTR }),
  Streets: L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 19, attribution: OSM_ATTR }),
  Terrain: L.tileLayer("https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png", {
    maxZoom: 19, maxNativeZoom: 17, subdomains: "abc",
    attribution: `${OSM_ATTR}, SRTM | Style &copy; <a href="https://opentopomap.org">OpenTopoMap</a> (CC-BY-SA)`,
  }),
  Satellite: L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}", {
    maxZoom: 19, attribution: "Tiles &copy; Esri",
  }),
};
// The satellite pictures get country and state borders and place names drawn over them, from
// OpenFreeMap's vector tiles (free, no key). Drawn in the browser by MapLibre GL, so the text is
// sharp and in a modern font; Esri's ready-made label pictures look dated. MapLibre is 1 MB, so
// it's only loaded once Satellite is picked. Without WebGL, Esri's labels are used instead.
const SAT_NAME = ["coalesce", ["get", "name:en"], ["get", "name_en"], ["get", "name"]];
const SAT_HALO = { "text-halo-color": "rgba(0,0,0,0.75)", "text-halo-width": 1.3, "text-halo-blur": 0.6 };
const satPlace = (id, filter, { font = "Noto Sans Regular", size, color = "#fff", upper = false, spacing = 0,
  minzoom = 0, maxzoom = 24, sortKey }) => ({
  id, type: "symbol", source: "omt", "source-layer": "place", minzoom, maxzoom, filter,
  layout: {
    "text-field": SAT_NAME, "text-font": typeof font === "string" ? [font] : font, "text-size": size,
    "text-max-width": 8, "text-transform": upper ? "uppercase" : "none", "text-letter-spacing": spacing,
    ...(sortKey ? { "symbol-sort-key": sortKey } : {}),
  },
  paint: { "text-color": color, ...SAT_HALO },
});
// Later layers win when labels collide: countries, then cities, then states, then towns.
const SAT_LABEL_STYLE = {
  version: 8,
  glyphs: "https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf",
  sources: { omt: { type: "vector", url: "https://tiles.openfreemap.org/planet" } },
  layers: [
    { id: "states", type: "line", source: "omt", "source-layer": "boundary", minzoom: 3,
      filter: ["all", ["==", ["get", "admin_level"], 4], ["!=", ["get", "maritime"], 1]],
      paint: { "line-color": "rgba(255,255,255,0.35)", "line-width": 0.8, "line-dasharray": [3, 2] } },
    { id: "countries", type: "line", source: "omt", "source-layer": "boundary",
      filter: ["all", ["==", ["get", "admin_level"], 2], ["!=", ["get", "maritime"], 1]],
      layout: { "line-join": "round" },
      paint: { "line-color": "rgba(255,255,255,0.6)", "line-width": ["interpolate", ["linear"], ["zoom"], 2, 0.6, 8, 1.4] } },
    ...["Point", "LineString"].map((geom) => ({
      id: `water-${geom}`, type: "symbol", source: "omt", "source-layer": "water_name",
      filter: ["==", ["geometry-type"], geom],
      layout: {
        "text-field": SAT_NAME, "text-font": ["Noto Sans Italic"], "text-max-width": 6, "text-letter-spacing": 0.12,
        "text-size": ["interpolate", ["linear"], ["zoom"], 1, 11, 8, 15],
        "symbol-placement": geom === "Point" ? "point" : "line",
      },
      paint: { "text-color": "#a8d8f8", "text-halo-color": "rgba(0,20,40,0.6)", "text-halo-width": 1.2, "text-halo-blur": 0.6 },
    })),
    satPlace("towns", ["in", ["get", "class"], ["literal", ["town", "village"]]], { minzoom: 8,
      size: ["interpolate", ["linear"], ["zoom"], 8, 11, 12, 14], color: "rgba(255,255,255,0.9)" }),
    satPlace("state-names", ["==", ["get", "class"], "state"], { minzoom: 5, maxzoom: 8, upper: true, spacing: 0.15,
      size: ["interpolate", ["linear"], ["zoom"], 5, 9, 8, 11], color: "rgba(255,255,255,0.6)" }),
    satPlace("cities", ["==", ["get", "class"], "city"], { minzoom: 3, sortKey: ["get", "rank"],
      font: ["case", ["==", ["get", "capital"], 2], ["literal", ["Noto Sans Bold"]], ["literal", ["Noto Sans Regular"]]],
      size: ["interpolate", ["linear"], ["zoom"], 3, 11, 7, 14, 11, 18] }),
    satPlace("country-names", ["==", ["get", "class"], "country"], { maxzoom: 8, upper: true, spacing: 0.12,
      font: "Noto Sans Bold", sortKey: ["get", "rank"], size: ["interpolate", ["linear"], ["zoom"], 2, 10, 6, 15] }),
  ],
};
// One credit in Leaflet's line, instead of MapLibre's own wording for each tile source.
const SAT_LABEL_ATTR = 'Labels: <a href="https://openfreemap.org">OpenFreeMap</a> &copy; <a href="https://www.openmaptiles.org/">OpenMapTiles</a> &copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>';
const hasWebGL = (() => {
  try { return !!document.createElement("canvas").getContext("webgl2"); } catch { return false; }
})();
let maplibreLoad = null;
function loadMaplibre() {
  const script = (src) => new Promise((ok, fail) => {
    const s = document.createElement("script");
    s.src = src; s.onload = ok; s.onerror = fail;
    document.head.appendChild(s);
  });
  if (!maplibreLoad) {
    const css = document.createElement("link");
    css.rel = "stylesheet"; css.href = "static/vendor/maplibre/maplibre-gl.css";
    document.head.appendChild(css);
    maplibreLoad = script("static/vendor/maplibre/maplibre-gl.js")
      .then(() => script("static/vendor/maplibre/leaflet-maplibre-gl.js"));
  }
  return maplibreLoad;
}
const esriLabels = () => L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}", {
  maxZoom: 19, pane: "satLabels",
});
// Above the base map, below everything drawn on it.
const SatelliteLabels = L.Layer.extend({
  onAdd(m) {
    if (!m.getPane("satLabels")) m.createPane("satLabels").style.zIndex = 250;
    const use = (layer) => { if (this._map === m) { this._inner = layer.addTo(m); } };
    if (!hasWebGL) return use(esriLabels());
    loadMaplibre().then(
      () => use(L.maplibreGL({ style: SAT_LABEL_STYLE, pane: "satLabels", interactive: false,
        attributionControl: { customAttribution: SAT_LABEL_ATTR } })),
      () => { maplibreLoad = null; use(esriLabels()); });
  },
  onRemove() { this._inner?.remove(); this._inner = null; },
});
const satelliteLabels = () => new SatelliteLabels();
const mapLabels = satelliteLabels();
baseLayers.Satellite.on("add", () => mapLabels.addTo(map)).on("remove", () => mapLabels.remove());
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

// ------------------------------------------------------------ map status
const metersPerPx = () => (156543.03 * Math.cos((map.getCenter().lat * Math.PI) / 180)) / 2 ** map.getZoom();
const mapStatus = new Map();  // key -> message; shown bottom-left
function setMapStatus(key, msg) {
  if (msg) mapStatus.set(key, msg); else mapStatus.delete(key);
  $("map-status").textContent = [...mapStatus.values()].join(" · ");
  $("map-status").classList.toggle("hidden", !mapStatus.size);
}
