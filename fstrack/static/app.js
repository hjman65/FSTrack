"use strict";

// ---------------------------------------------------------------- helpers
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const fmtInt = (n) => (n == null ? "—" : Math.round(n).toLocaleString());
const pad = (n) => String(n).padStart(2, "0");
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
const PHASE_LABEL = { idle: "No flight", taxi_out: "Taxi out", airborne: "Airborne", landed: "Landed" };

// -------------------------------------------------------------------- map
const map = L.map("map", { zoomControl: false, worldCopyJump: true }).setView([30, -40], 3);
L.control.zoom({ position: "topright" }).addTo(map);
const baseLayers = {
  Dark: L.tileLayer("https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png", {
    maxZoom: 19, subdomains: "abcd",
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> &copy; <a href="https://carto.com/">CARTO</a>',
  }),
  Streets: L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 19, attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
  }),
  Satellite: L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}", {
    maxZoom: 19, attribution: "Tiles &copy; Esri",
  }),
};
baseLayers.Dark.addTo(map);
L.control.layers(baseLayers, null, { position: "topright" }).addTo(map);

const PLANE_SVG = `<svg class="plane" viewBox="0 0 24 24" width="34" height="34"><path fill="#38bdf8" stroke="#0b1220" stroke-width=".8"
  d="M21 16v-2l-8-5V3.5a1.5 1.5 0 0 0-3 0V9l-8 5v2l8-2.5V19l-2 1.5V22l3.5-1 3.5 1v-1.5L13 19v-5.5z"/></svg>`;
const planeIcon = L.divIcon({ className: "", html: PLANE_SVG, iconSize: [34, 34], iconAnchor: [17, 17] });
let planeMarker = null;
const trail = L.polyline([], { color: "#38bdf8", weight: 3, opacity: 0.8 }).addTo(map);
let trailFlightId = null;
let follow = true;
let firstFix = true;

// ------------------------------------------------------------------ views
let view = "live";
const logLayer = L.layerGroup().addTo(map);
document.querySelectorAll(".tab").forEach((b) => b.addEventListener("click", () => setView(b.dataset.view)));
function setView(v) {
  view = v;
  document.querySelectorAll(".tab").forEach((b) => b.classList.toggle("active", b.dataset.view === v));
  $("live").classList.toggle("hidden", v !== "live");
  $("logbook").classList.toggle("hidden", v !== "logbook");
  logLayer.clearLayers();
  $("detail").classList.add("hidden");
  if (v === "logbook") loadLogbook();
}

$("follow").addEventListener("click", () => {
  follow = !follow;
  $("follow").classList.toggle("on", follow);
  if (follow && planeMarker) map.panTo(planeMarker.getLatLng());
});
map.on("dragstart", () => { if (view === "live" && follow) { follow = false; $("follow").classList.remove("on"); } });

// -------------------------------------------------------------- live data
let lastEventSeq = null;
function connect() {
  const ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}${location.pathname.replace(/[^/]*$/, "")}ws/live`);
  ws.onmessage = (m) => render(JSON.parse(m.data));
  ws.onclose = () => {
    setConn("off", "FSTrack offline");
    setTimeout(connect, 2000);
  };
}

function setConn(cls, text) {
  $("conn").className = `pill ${cls}`;
  $("conn").querySelector("span").textContent = text;
}

function render(s) {
  // After a self-update the server comes back as a new version: load its new UI.
  if (pageVersion === null) pageVersion = s.version;
  else if (s.version !== pageVersion) { location.reload(); return; }
  lastSnapshot = s;
  renderUpdate(s.update);

  if (s.connected) setConn("on", s.sim);
  else setConn("wait", `Waiting for sim (${s.searching.join(", ")})`);

  const t = s.telemetry, f = s.flight;
  $("i-alt").textContent = t ? fmtInt(t.alt_ft) : "—";
  $("i-agl").textContent = t ? fmtInt(t.on_ground ? 0 : t.agl_ft) : "—";
  $("i-ias").textContent = t ? fmtInt(t.ias_kt) : "—";
  $("i-gs").textContent = t ? fmtInt(t.ground_speed_kt) : "—";
  $("i-vs").textContent = t ? (t.vs_fpm > 0 ? "+" : "") + fmtInt(t.vs_fpm) : "—";
  $("i-hdg").textContent = t ? String(Math.round(t.heading) % 360).padStart(3, "0") : "—";
  $("aircraft").textContent = t && t.aircraft ? `Aircraft: ${t.aircraft}` : "";

  $("phase").textContent = PHASE_LABEL[f.phase] || f.phase;
  $("phase").className = `phase ${f.phase}`;
  $("route").textContent = f.flight_id ? `${f.dep_ident || "????"} → ····` : "—";
  const start = f.block_off || f.takeoff;
  $("f-elapsed").textContent = start && t ? fmtDur(t.timestamp - start) : "—";
  $("f-dist").textContent = f.flight_id ? `${f.distance_nm} nm` : "—";
  $("f-land").innerHTML = f.landing_vs_fpm != null ? `<span class="${lrClass(f.landing_vs_fpm)}">${lrText(f.landing_vs_fpm)}</span>` : "—";

  if (t) updatePlane(t, f);
  else if (planeMarker) { map.removeLayer(planeMarker); planeMarker = null; }

  for (const e of s.events) {
    if (lastEventSeq !== null && e.seq > lastEventSeq) onEvent(e.event);
  }
  lastEventSeq = s.events.length ? s.events[s.events.length - 1].seq : (lastEventSeq ?? 0);
}

function updatePlane(t, f) {
  const ll = [t.lat, t.lon];
  if (!planeMarker) planeMarker = L.marker(ll, { icon: planeIcon, interactive: false, zIndexOffset: 1000 }).addTo(map);
  else planeMarker.setLatLng(ll);
  const svg = planeMarker.getElement()?.querySelector("svg");
  if (svg) svg.style.transform = `rotate(${t.heading}deg)`;

  if (f.flight_id !== trailFlightId) {
    trailFlightId = f.flight_id;
    trail.setLatLngs([]);
    if (f.flight_id) {
      fetch(`api/flights/${f.flight_id}`).then((r) => r.ok && r.json()).then((d) => {
        if (d && trailFlightId === d.id) trail.setLatLngs(d.track.map((p) => [p[1], p[2]]).concat(trail.getLatLngs()));
      });
    }
  }
  if (f.flight_id) {
    const pts = trail.getLatLngs();
    const lastPt = pts[pts.length - 1];
    if (!lastPt || lastPt.distanceTo(ll) > 30) trail.addLatLng(ll);
  }
  if (view === "live" && (follow || firstFix)) {
    if (firstFix) map.setView(ll, 11); else map.panTo(ll, { animate: true, duration: 0.25 });
    firstFix = false;
  }
}

let toastTimer = null;
function onEvent(ev) {
  const [kind, arg] = ev.split(":");
  const msg = {
    block_off: "Block off: flight started",
    started_airborne: "Flight started (in the air)",
    takeoff: "Takeoff",
    touchdown: `Touchdown: ${arg} fpm`,
    bounce: "Bounce!",
    block_on: "Block on: flight saved to logbook",
    incomplete: "Flight saved as incomplete",
    discarded: "Flight discarded (never took off)",
  }[kind];
  if (!msg) return;
  const el = $("toast");
  el.textContent = msg;
  el.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add("hidden"), 5000);
  if (kind === "block_on" && view === "logbook") loadLogbook();
}

// ---------------------------------------------------------------- logbook
let selected = null;
async function loadLogbook() {
  const flights = await (await fetch("api/flights")).json();
  const done = flights.filter((f) => f.status !== "active");
  const hours = done.reduce((a, f) => a + Math.max(0, ((f.block_on || f.landing || 0) - (f.block_off || f.takeoff || 0))), 0) / 3600;
  const nm = done.reduce((a, f) => a + (f.distance_nm || 0), 0);
  $("totals").textContent = `${done.length} flights · ${hours.toFixed(1)} h · ${fmtInt(nm)} nm`;
  $("flights").innerHTML = flights.length ? flights.map(flightRow).join("") :
    `<p class="muted">No flights yet. Taxi out in your sim and FSTrack will start logging automatically.</p>`;
  $("flights").querySelectorAll(".flight").forEach((el) => el.addEventListener("click", () => showFlight(+el.dataset.id)));
}

function flightRow(f) {
  const start = f.block_off || f.takeoff, end = f.block_on || f.landing;
  const tag = f.status === "complete" ? "" : `<span class="tag ${esc(f.status)}">${esc(f.status)}</span>`;
  return `<div class="flight ${selected === f.id ? "sel" : ""}" data-id="${f.id}">
    <div class="r">${esc(f.dep_ident || "????")} → ${esc(f.arr_ident || "????")} ${tag}</div>
    <div class="right r">${start && end ? fmtDur(end - start) : "—"}</div>
    <div class="meta">${fmtDate(start)} · ${esc(f.aircraft || "unknown")} · ${esc(simName(f.sim))}</div>
    <div class="right meta">${fmtInt(f.distance_nm)} nm · <span class="${lrClass(f.landing_vs_fpm)}">${lrText(f.landing_vs_fpm)}</span></div>
  </div>`;
}
const simName = (s) => ({ msfs: "MSFS", xplane: "X-Plane", demo: "Demo" })[s] || s;

async function showFlight(id) {
  selected = id;
  document.querySelectorAll(".flight").forEach((el) => el.classList.toggle("sel", +el.dataset.id === id));
  const f = await (await fetch(`api/flights/${id}`)).json();
  logLayer.clearLayers();
  const pts = f.track.map((p) => [p[1], p[2]]);
  if (pts.length) {
    // Colour the line by altitude so climbs and descents stand out.
    const maxAlt = Math.max(1, ...f.track.map((p) => p[3]));
    const minAlt = Math.min(...f.track.map((p) => p[3]));
    for (let i = 1; i < f.track.length; i++) {
      const frac = (f.track[i][3] - minAlt) / Math.max(1, maxAlt - minAlt);
      L.polyline([pts[i - 1], pts[i]], { color: `hsl(${200 - frac * 160}, 90%, 60%)`, weight: 3 }).addTo(logLayer);
    }
    L.circleMarker(pts[0], { radius: 6, color: "#4ade80", fillOpacity: 1 }).bindTooltip(esc(f.dep_ident || "Start")).addTo(logLayer);
    L.circleMarker(pts[pts.length - 1], { radius: 6, color: "#f87171", fillOpacity: 1 }).bindTooltip(esc(f.arr_ident || "End")).addTo(logLayer);
    map.fitBounds(L.latLngBounds(pts), { paddingTopLeft: [460, 40], paddingBottomRight: [400, 40] });
  }

  const start = f.block_off || f.takeoff, end = f.block_on || f.landing;
  const d = $("detail");
  d.innerHTML = `
    <div class="row between"><h3>${esc(f.dep_ident || "????")} → ${esc(f.arr_ident || "????")}</h3>
      <button class="btn" id="close-detail">✕</button></div>
    <div class="names">${esc(f.dep_name || "Unknown departure")} → ${esc(f.arr_name || "Unknown arrival")}</div>
    <div class="muted">${fmtDate(start)} · ${esc(f.aircraft || "unknown aircraft")} · ${esc(simName(f.sim))}</div>
    <dl>
      <div><dt>Block time</dt><dd>${start && end ? fmtDur(end - start) : "—"}</dd></div>
      <div><dt>Air time</dt><dd>${f.takeoff && f.landing ? fmtDur(f.landing - f.takeoff) : "—"}</dd></div>
      <div><dt>Distance</dt><dd>${fmtInt(f.distance_nm)} nm</dd></div>
      <div><dt>Max altitude</dt><dd>${fmtInt(f.max_alt_ft)} ft</dd></div>
      <div><dt>Landing rate</dt><dd class="${lrClass(f.landing_vs_fpm)}">${lrText(f.landing_vs_fpm)}</dd></div>
      <div><dt>Landings</dt><dd>${f.landings ?? 0}</dd></div>
    </dl>
    <dt>Altitude profile</dt>
    ${profileSvg(f.track)}
    ${f.notes ? `<p class="muted">${esc(f.notes)}</p>` : ""}
    <div class="actions">
      <a class="btn" href="api/flights/${f.id}/geojson">Export GeoJSON</a>
      <button class="btn danger" id="del-flight">Delete</button>
    </div>`;
  d.classList.remove("hidden");
  $("close-detail").onclick = () => { d.classList.add("hidden"); logLayer.clearLayers(); selected = null; loadLogbook(); };
  $("del-flight").onclick = async () => {
    if (!confirm("Delete this flight from the logbook?")) return;
    const r = await fetch(`api/flights/${f.id}`, { method: "DELETE" });
    if (!r.ok) { alert((await r.json()).detail || "Delete failed"); return; }
    d.classList.add("hidden"); logLayer.clearLayers(); selected = null; loadLogbook();
  };
}

function profileSvg(track) {
  if (track.length < 2) return `<p class="muted">Not enough track data.</p>`;
  const W = 320, H = 90, t0 = track[0][0], t1 = track[track.length - 1][0];
  const maxAlt = Math.max(...track.map((p) => p[3])), minAlt = Math.min(0, ...track.map((p) => p[3]));
  const x = (t) => ((t - t0) / Math.max(1, t1 - t0)) * W;
  const y = (a) => H - 4 - ((a - minAlt) / Math.max(1, maxAlt - minAlt)) * (H - 14);
  const line = track.map((p) => `${x(p[0]).toFixed(1)},${y(p[3]).toFixed(1)}`).join(" ");
  return `<svg class="profile" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">
    <polygon points="0,${H} ${line} ${W},${H}" fill="rgba(56,189,248,.15)"/>
    <polyline points="${line}" fill="none" stroke="#38bdf8" stroke-width="1.5" vector-effect="non-scaling-stroke"/>
    <text x="4" y="12" fill="#94a3b8" font-size="10">${fmtInt(maxAlt)} ft</text></svg>`;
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
      !confirm("A flight is in progress. Updating restarts FSTrack, which ends the current flight " +
               "(it is kept in the logbook as incomplete). Update anyway?")) return;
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

connect();
