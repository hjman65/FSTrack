// Importing flights from other trackers.
"use strict";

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
