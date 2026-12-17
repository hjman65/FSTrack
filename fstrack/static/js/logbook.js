// The logbook page and a logbook flight on the map.
"use strict";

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
