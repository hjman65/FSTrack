// Airport diagrams and taxi routes.
"use strict";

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
