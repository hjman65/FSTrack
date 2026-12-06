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
  for (const id of ["live", "plan", "logbook", "settings"]) $(id).classList.toggle("hidden", v !== id);
  logLayer.clearLayers();
  $("detail").classList.add("hidden");
  // The loaded plan's route shows everywhere except the logbook, which draws each flight's own plan.
  if (v === "logbook") map.removeLayer(planLayer); else planLayer.addTo(map);
  if (v === "logbook") loadLogbook();
  if (v === "plan") renderPlanView(true);
  if (v === "settings") loadSettings();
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
  const p = s.plan;
  const planned = p && (!f.flight_id || f.plan_id === p.ofp_id);
  if (planned) $("route").textContent = `${p.origin} → ${p.destination}`;
  else $("route").textContent = f.flight_id ? `${f.dep_ident || "????"} → ····` : "—";
  $("callsign").textContent = planned && p.callsign ? `${p.callsign}${p.aircraft_icao ? " · " + p.aircraft_icao : ""}` : "";
  renderProgress(planned ? s.progress : null);
  if ((p?.ofp_id || null) !== loadedPlanId) loadPlan(p?.ofp_id || null);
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
    <div class="meta">${fmtDate(start)} · ${f.callsign ? esc(f.callsign) + " · " : ""}${esc(f.aircraft || "unknown")} · ${esc(simName(f.sim))}</div>
    <div class="right meta">${fmtInt(f.distance_nm)} nm · <span class="${lrClass(f.landing_vs_fpm)}">${lrText(f.landing_vs_fpm)}</span></div>
  </div>`;
}
const simName = (s) => ({ msfs: "MSFS", xplane: "X-Plane", demo: "Demo" })[s] || s;

async function showFlight(id) {
  selected = id;
  document.querySelectorAll(".flight").forEach((el) => el.classList.toggle("sel", +el.dataset.id === id));
  const f = await (await fetch(`api/flights/${id}`)).json();
  logLayer.clearLayers();
  if (f.plan) drawRoute(f.plan.fixes, logLayer, { labels: false });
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
    <div class="muted">${fmtDate(start)} · ${f.callsign ? esc(f.callsign) + " · " : ""}${esc(f.aircraft || "unknown aircraft")} · ${esc(simName(f.sim))}</div>
    ${f.plan ? planVsActual(f, f.plan) : ""}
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
      ${f.plan ? `<button class="btn" id="flight-ofp">View OFP</button>` : ""}
      <a class="btn" href="api/flights/${f.id}/geojson">Export GeoJSON</a>
      <button class="btn danger" id="del-flight">Delete</button>
    </div>`;
  d.classList.remove("hidden");
  if (f.plan) $("flight-ofp").onclick = () => openOfp(`api/plans/${encodeURIComponent(f.plan.ofp_id)}/ofp`);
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

// --------------------------------------------------------------- settings
let settings = { simbrief_user: "", weight_unit: null };
const weightUnit = () => settings.weight_unit || currentPlan?.units || "kg";
function fmtWeight(kg) {
  if (kg == null) return "—";
  return weightUnit() === "lb" ? `${fmtInt(kg * 2.20462)} lb` : `${fmtInt(kg)} kg`;
}
const fmtTime = (ts) => (ts ? new Date(ts * 1000).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" }) : "—");

async function loadSettings() {
  try { settings = await (await fetch("api/settings")).json(); } catch { return; }
  $("set-simbrief").value = settings.simbrief_user || "";
  $("set-weight").value = settings.weight_unit || "";
  $("set-version").textContent = pageVersion ? `v${pageVersion}` : "";
}
$("settings-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const r = await fetch("api/settings", {
    method: "PUT", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ simbrief_user: $("set-simbrief").value, weight_unit: $("set-weight").value || null }),
  });
  if (!r.ok) { showToast("Couldn't save settings"); return; }
  settings = await r.json();
  $("set-saved").textContent = "Saved";
  setTimeout(() => ($("set-saved").textContent = ""), 2000);
});
$("set-check").addEventListener("click", () => $("version").click());

// ----------------------------------------------------------- flight plan
let currentPlan = null;
let loadedPlanId = null;
const planLayer = L.layerGroup().addTo(map);
const PLAN_COLOR = "#e879f9";

map.on("zoomend", () => map.getContainer().classList.toggle("hide-wpt", map.getZoom() < 7));
map.getContainer().classList.add("hide-wpt");

function drawRoute(fixes, layer, { labels }) {
  if (!fixes || fixes.length < 2) return null;
  const pts = fixes.map((f) => [f.lat, f.lon]);
  L.polyline(pts, { color: PLAN_COLOR, weight: 2.5, opacity: 0.85, dashArray: "8 6", interactive: false }).addTo(layer);
  fixes.forEach((f, i) => {
    const end = i === 0 || i === fixes.length - 1;
    const m = L.circleMarker([f.lat, f.lon], {
      radius: end ? 5 : 3.5, color: PLAN_COLOR, weight: 2, fillColor: "#0b1220", fillOpacity: 1,
    }).addTo(layer);
    const alt = f.alt_ft != null && !end ? ` · ${f.alt_ft >= 18000 ? "FL" + Math.round(f.alt_ft / 100) : fmtInt(f.alt_ft) + " ft"}` : "";
    m.bindTooltip(`${esc(f.ident)}${f.via && f.via !== "DCT" ? " via " + esc(f.via) : ""}${alt}`, labels
      ? { permanent: true, direction: "right", offset: [6, 0], className: "wpt-label" } : {});
  });
  return L.latLngBounds(pts);
}

async function loadPlan(id) {
  loadedPlanId = id;
  planLayer.clearLayers();
  if (!id) { currentPlan = null; if (view === "plan") renderPlanView(false); return; }
  const r = await fetch("api/plan");
  if (!r.ok || loadedPlanId !== id) return;
  currentPlan = await r.json();
  drawRoute(currentPlan.fixes, planLayer, { labels: true });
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

$("sb-new").addEventListener("click", async () => {
  // Open the window first: browsers block pop-ups opened after an await.
  const w = window.open("about:blank", "_blank");
  const { url } = await (await fetch("api/simbrief/dispatch")).json();
  if (w) { w.opener = null; w.location = url; } else location.href = url;
});

function renderPlanView(fit) {
  const body = $("plan-body");
  const p = currentPlan;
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
      <button class="btn danger" id="plan-clear">Clear plan</button>
    </div>
    <div id="apt-dep"></div>
    <div id="apt-arr"></div>
    ${p.alternate ? `<p class="muted">Alternate: <span class="mono">${esc(p.alternate.icao)}</span> ${esc(p.alternate.name || "")}</p>` : ""}`;
  $("plan-ofp")?.addEventListener("click", () => openOfp("api/plan/ofp"));
  $("plan-clear").addEventListener("click", async () => {
    if (!confirm("Clear the loaded flight plan?")) return;
    await fetch("api/plan", { method: "DELETE" });
    loadPlan(null);
  });
  airportCard("apt-dep", "Departure", p.origin);
  airportCard("apt-arr", "Arrival", p.destination);
  if (fit) {
    const b = L.latLngBounds(p.fixes.map((f) => [f.lat, f.lon]));
    if (b.isValid()) map.fitBounds(b, { paddingTopLeft: [460, 40], paddingBottomRight: [40, 40] });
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

function renderProgress(pr) {
  $("progress").classList.toggle("hidden", !pr);
  if (!pr) return;
  $("p-next").textContent = `${pr.next.ident} · ${pr.next.dist_nm} nm${pr.next.eta ? " · " + fmtTime(pr.next.eta) : ""}`;
  $("p-dest").textContent = `${fmtInt(pr.to_go_nm)} nm${pr.dest_eta ? " · ETA " + fmtTime(pr.dest_eta) : ""}`;
  $("p-tod-row").classList.toggle("hidden", pr.tod_nm == null);
  $("p-tod").textContent = pr.tod_nm != null ? `in ${fmtInt(pr.tod_nm)} nm` : "";
  $("p-off").classList.toggle("hidden", !pr.off_route);
  $("p-off").textContent = `Off route · ${pr.xtk_nm} nm`;
}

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
const runwayLayer = L.layerGroup().addTo(map);
let runwayData = [], runwayBox = null, runwayTimer = null;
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
      color: planned ? "#f0abfc" : "#94a3b8", weight: widthPx, opacity: 0.8, lineCap: "butt",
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
map.on("moveend zoomend", () => { clearTimeout(runwayTimer); runwayTimer = setTimeout(refreshRunways, 300); });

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

loadSettings();
connect();
