// VATSIM controllers on the map.
"use strict";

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
