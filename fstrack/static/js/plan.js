// The SimBrief flight plan, on its page and on the map.
"use strict";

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
