// Radar, forecast rain, METARs and SIGMETs on the map.
"use strict";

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
