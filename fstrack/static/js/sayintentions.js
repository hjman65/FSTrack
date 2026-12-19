// SayIntentions.AI: the ATC page.
"use strict";

// ------------------------------------------------------------- SayIntentions.AI
// While a SayIntentions flight runs on this PC: its radio transcript, clearances, ATIS and the
// frequencies to use (Live flight page), and your gate (map).
// FSTrack's server talks to SayIntentions; asked every 5 s while one of those views is open.
let si = null;
let siCommsKey = "", siMapKey = "";
const siLayer = L.layerGroup();
addOverlay(siLayer, "SayIntentions gate", true);
// What a frequency is for, in the order a flight uses them. Each source has its own words for the
// same position ("DEL", "CLNC DEL", "CLEARANCE"), so they're matched by pattern: by its type first,
// then by its name.
const FREQ_KINDS = [
  ["atis", /ATIS/, "ATIS", "Recorded weather and runways in use. Listen to it first."],
  ["clr", /CLEAR|CLE?A?RA?NC|CLNC|CLD|^DEL|DELIV|^CD$|PRE.?TAXI|GCCD/, "Clearance delivery", "Your flight plan clearance, before pushback."],
  ["gnd", /GND|GROUND|RMP|RAMP|APRON|^SMC/, "Ground", "Pushback, and taxi to and from the runway."],
  ["twr", /TWR|TOWER/, "Tower", "Takeoff and landing clearance."],
  ["appdep", /A\/D|APP.*DEP|TCA|TMA|RDR|RADAR/, "Approach and departure", "Radar control after takeoff, and on the way in to land."],
  ["dep", /DEP/, "Departure", "Radar control after takeoff, while you climb out."],
  ["app", /APP|ARR|^DIR|GCA/, "Approach", "Radar control on the way in to land."],
  ["ctr", /CTR|CNTR|CENT|^ACC$|ARTC|CONTROL|OCEANIC/, "Center", "En route, above approach and departure."],
  ["ctaf", /CTAF|UNIC|^ATF$|^MF$|A\/[AG]|TIBA|MULTI/, "Unicom / CTAF", "No controller: pilots tell each other what they're doing."],
  ["wx", /A[WS]OS|WEATHER|^WX|^PTD$/, "Weather station", "Automatic weather report."],
  ["info", /AFIS|INFO|FIS|RADIO|RDO|RCO|FSS|FIA/, "Information / radio", "Flight information and advice, not clearances."],
  ["other", /^/, "Other", "Airport operations and other services."],
];
const freqKind = (type, name = "") => {
  for (const text of [type, name]) {
    const t = String(text || "").trim().toUpperCase(), k = FREQ_KINDS.findIndex(([, re], i) => i < FREQ_KINDS.length - 1 && re.test(t));
    if (k >= 0) return k;
  }
  return FREQ_KINDS.length - 1;
};
const siRank = (t) => freqKind(t);
const siFreq = (f) => { const n = parseFloat(f); return Number.isFinite(n) ? n.toFixed(3) : String(f || ""); };

// Everything on the ATC page and the map; elsewhere only whether it's running, for the ATC tab.
async function pollSI() {
  if (STANDALONE || document.hidden) return;
  const full = view === "atc" || view === "map", was = !!si?.running;
  try {
    const r = await fetch(`api/sayintentions${full ? "" : "?brief=1"}`);
    if (!r.ok) return;
    const d = await r.json();
    si = full ? d : d.running ? { ...si, ...d } : null;
  } catch { return; }
  renderSI();
  if (view === "atc" && si?.running) pollDL();
  $("atc-tab").classList.toggle("hidden", !si?.running);
  if (view === "atc" && !si?.running) {  // closed while its page was open
    setView("live");
    if (was) showToast("SayIntentions isn't running any more");
  }
}
setInterval(pollSI, 5000);

function siHere() {
  return (si?.airspace?.frequencies || []).filter((f) => f.here).sort((a, b) => siRank(a.type) - siRank(b.type));
}

function renderSI() {
  const on = !!si?.running, fl = si?.flight || {};
  const here = siHere();
  $("si-sub").textContent = [fl.callsign, here.length ? `${here[0].callsign || here[0].type} ${siFreq(here[0].freq)}` : ""].filter(Boolean).join(" · ");
  $("si-chip").classList.toggle("hidden", !(on && here.length));
  if (here.length) $("si-chip").innerHTML = `<span>${esc(here[0].callsign || here[0].type)}</span><b>${esc(siFreq(here[0].freq))}</b>`;
  renderSIMap(on ? si : null);
  if (!on) return;

  // The transcript, oldest first, kept scrolled to the newest unless you've scrolled up.
  const box = $("si-comms"), comms = si.comms || [];
  const key = `${si.transcript}|${si.comms_error}|${comms.length ? comms[comms.length - 1].id : ""}`;
  if (key !== siCommsKey) {
    siCommsKey = key;
    const atEnd = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
    box.innerHTML = !si.transcript
      ? `<p class="muted">Add your SayIntentions developer key in <button class="linkbtn" data-goto="settings" type="button">Settings</button>
          to see the radio transcript, ATIS and frequencies here.</p>`
      : (si.comms_error ? `<p class="err">${esc(si.comms_error)}</p>` : "")
        + (comms.length ? comms.map((c) => `<div class="si-msg${c.acars ? " acars" : ""}">
            <div class="si-meta"><span class="mono">${c.t ? esc(String(c.t).slice(11, 16)) + "Z" : ""}</span>
              ${esc(c.station || "")}${c.freq ? ` · <span class="mono">${esc(siFreq(c.freq))}</span>` : ""}${c.acars ? ` <i>ACARS</i>` : ""}</div>
            ${c.pilot ? `<p class="you">${esc(c.pilot)}</p>` : ""}${c.atc ? `<p class="atc">${esc(c.atc)}</p>` : ""}</div>`).join("")
          : `<p class="muted">Nothing said on the radio yet.</p>`);
    if (atEnd) box.scrollTop = box.scrollHeight;
  }
  $("si-wilco").classList.toggle("hidden", !si.transcript);

  // What ATC has given you
  const rows = [];
  const add = (k, v, cls = "") => { if (v) rows.push(`<div><span>${k}</span><span class="${cls}">${esc(v)}</span></div>`); };
  add("Callsign", fl.callsign);
  if (si.squawk?.assigned) {
    const ok = si.squawk.matches !== false;
    rows.push(`<div><span>Squawk</span><span class="${ok ? "" : "warn"}">${esc(si.squawk.assigned)}${ok ? "" : ` (set ${esc(si.squawk.code || "—")})`}</span></div>`);
  }
  add("SID", fl.sid); add("STAR", fl.star);
  add("Departure runway", fl.dep_runway); add("Arrival runway", fl.arr_runway || fl.runway);
  add("Gate", fl.gate);
  add("Cleared for takeoff", fl.cleared_for_takeoff ? `Runway ${fl.cleared_for_takeoff}` : "", "good");
  add("Cleared to land", fl.cleared_for_landing ? `Runway ${fl.cleared_for_landing}` : "", "good");
  $("si-clear").innerHTML = rows.join("") || `<p class="muted">No clearance yet.</p>`;

  // Frequencies where you are: the one for your altitude first
  const near = [...here, ...(si.airspace?.frequencies || []).filter((f) => !f.here)].slice(0, 6);
  $("si-freqs").innerHTML = near.length ? `<h3 class="si-h">Frequencies</h3>${near.map((f) => `<div class="si-freq${f.here ? " here" : ""}">
      <b>${esc(siFreq(f.freq))}</b><span>${esc(f.callsign || f.type)}</span></div>`).join("")}` : "";

  // ATIS for your airports
  $("si-atis").innerHTML = Object.entries(si.airports || {}).filter(([, a]) => a.atis || a.metar).map(([code, a]) => {
    const wind = a.wind_dir != null && a.wind_kt != null ? ` · wind ${pad(Math.round(a.wind_dir) % 360).padStart(3, "0")}/${Math.round(a.wind_kt)}` : "";
    return `<details class="si-atis"><summary><b>${esc(code)}</b> ATIS${a.active_runway ? ` · runway ${esc(a.active_runway)}` : ""}${wind}</summary>
      ${a.atis ? `<p>${esc(a.atis)}</p>` : ""}${a.metar ? `<p class="mono small">${esc(a.metar)}</p>` : ""}${a.taf ? `<p class="mono small muted">${esc(a.taf)}</p>` : ""}</details>`;
  }).join("");
}

// On the map: the gate ATC gave you. (An airport's frequencies are on its card: click its code.)
function renderSIMap(s) {
  const fl = s?.flight || {};
  const key = JSON.stringify([fl.gate, fl.gate_lat, fl.gate_lon]);
  if (key === siMapKey) return;
  siMapKey = key;
  siLayer.clearLayers();
  if (fl.gate && fl.gate_lat != null && fl.gate_lon != null) {
    L.circleMarker([fl.gate_lat, fl.gate_lon], { radius: 6, color: "#0b1220", weight: 2, fillColor: "#4ADE80", fillOpacity: 1 })
      .bindTooltip(`Gate ${esc(fl.gate)}`, { permanent: true, direction: "right", offset: [8, 0], className: "wpt-label step" })
      .addTo(siLayer);
  }
}

// ---------------------------------------------------------------- datalink clearance (PDC)
// Asked for by CPDLC over SayIntentions' datalink (acars.py on the PC); the answer is shown here, and on the
// phone as a notification, with WILCO and UNABLE. "Message to ATC" sends a telex the same way.
const DL_FIELDS = ["callsign", "type", "stand", "origin", "dest", "atis"];
let dl = null, dlKey = "", dlFormOpen = false;
async function pollDL() {
  try {
    const r = await fetch("api/acars");
    if (!r.ok) return;
    dl = await r.json();
  } catch { return; }
  renderDL();
}
const agoText = (s) => (s < 60 ? "just now" : `${fmtMins(s / 60)} ago`);
function renderDL() {
  if (!dl) return;
  // Fill in what SayIntentions and the plan know, without overwriting what's been typed.
  for (const k of DL_FIELDS) {
    const el = $(`dl-${k}`);
    if (!el.value && document.activeElement !== el && dl.suggest?.[k]) el.value = dl.suggest[k];
  }
  // Messages go to whoever has the clearance, or the departure airport, unless you say otherwise.
  const to = $("si-acars-to"), toWho = dl.station || dl.suggest?.origin;
  if (!to.value && document.activeElement !== to && toWho) to.value = toWho;
  const msgs = dl.messages || [];
  // Once asked, the answer matters more than the form: it comes back with "New request".
  const asked = !!dl.request && (dl.waiting || msgs.length > 0);
  $("dl-form").classList.toggle("hidden", asked && !dlFormOpen);
  $("dl-again").classList.toggle("hidden", !asked || dlFormOpen);
  $("dl-status").innerHTML = dl.error ? `<span class="err">${esc(dl.error)}</span>`
    : dl.waiting ? `Requested ${esc(agoText(dl.sent_ago_s))}. Waiting for ${esc(dl.station)}…`
    : dl.request && !msgs.length ? "Requested." : "";
  // Rebuilt only when something changed, so a button isn't swapped out from under a tap.
  const key = JSON.stringify(msgs.map((m) => [m.id, m.answered]));
  if (key === dlKey) return;
  dlKey = key;
  $("dl-msgs").innerHTML = msgs.slice().reverse().map((m) => {
    const open = m.answers.length && (!m.answered || m.answered === "STANDBY");
    return `<div class="dl-msg"><div class="si-meta">${esc(m.from)}${m.kind === "telex" ? " <i>telex</i>" : ""}</div>
      <pre>${esc(m.text)}</pre>${open ? `<div class="row wrap">${m.answers.filter((a) => a !== m.answered).map((a) =>
        `<button class="btn${a === "WILCO" || a === "ROGER" || a === "AFFIRM" ? " primary" : ""}" type="button" data-dl="${m.id}" data-answer="${esc(a)}">${esc(a)}</button>`).join("")}</div>`
      : m.answered ? `<p class="muted small">${esc(m.answered)} sent</p>` : ""}</div>`;
  }).join("");
}
$("dl-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const body = Object.fromEntries(DL_FIELDS.map((k) => [k, $(`dl-${k}`).value.trim()]));
  if (!await postJson("api/acars/pdc", body, "Couldn't send the request")) return;
  showToast("Clearance requested");
  dlFormOpen = false;
  pollDL();
});
$("dl-again").addEventListener("click", () => { dlFormOpen = true; renderDL(); });
$("dl-msgs").addEventListener("click", async (e) => {
  const b = e.target instanceof Element ? e.target.closest("[data-dl]") : null;
  if (!b) return;
  b.disabled = true;
  if (!await postJson("api/acars/reply", { id: Number(b.dataset.dl), answer: b.dataset.answer }, "Couldn't send the answer")) {
    b.disabled = false;
    return;
  }
  showToast(`${b.dataset.answer} sent`);
  pollDL();
});

$("si-acars").addEventListener("submit", async (e) => {
  e.preventDefault();
  const text = $("si-acars-text").value.trim();
  if (!text) return;
  const body = { to: $("si-acars-to").value.trim(), text, callsign: $("dl-callsign").value.trim() };
  const d = await postJson("api/acars/telex", body, "Couldn't send the message");
  if (!d) return;
  $("si-acars-text").value = "";
  showToast(`Sent to ${d.to}`);
  pollDL();
});
$("si-wilco").addEventListener("click", async () => {
  const d = await postJson("api/sayintentions/wilco", undefined, "SayIntentions didn't answer");
  if (!d) return;
  showToast(d.accepted ? `Contact ${d.station || "the next controller"}${d.frequency ? ` on ${siFreq(d.frequency)}` : ""}` : d.message || "No frequency change to accept");
});
