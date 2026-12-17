// The dashboard and the live flight page.
"use strict";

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
    el._base = (name === "Dark" ? darkMap : L.tileLayer)(src._url, { ...src.options }).addTo(el._mini);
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
