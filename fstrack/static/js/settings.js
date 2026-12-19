// The settings page, the accent colour and phone pairing.
"use strict";

// --------------------------------------------------------------- settings
let settings = { simbrief_user: "", weight_unit: null };
const weightUnit = () => settings.weight_unit || currentPlan?.units || "kg";
function fmtWeight(kg) {
  if (kg == null) return "—";
  return weightUnit() === "lb" ? `${fmtInt(kg * 2.20462)} lb` : `${fmtInt(kg)} kg`;
}
// The time of day where clocks are `h` hours from UTC, written as fmtTime writes this device's own.
const fmtTimeAt = (ts, h) => new Date((ts + h * 3600) * 1000).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", timeZone: "UTC" });
const fmtTime = (ts) => (ts ? new Date(ts * 1000).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" }) : "—");

async function loadSettings() {
  try { settings = await (await fetch("api/settings")).json(); } catch { return; }
  $("set-simbrief").value = settings.simbrief_user || "";
  $("set-weight").value = settings.weight_unit || "";
  $("set-vatsim-record").checked = settings.vatsim_record !== false;
  $("set-version").textContent = pageVersion ? `v${pageVersion}` : "";
  document.querySelectorAll('input[name="logbook-keep"]').forEach((r) => (r.checked = r.value === (settings.logbook_keep || "all")));
  loadSISettings();
  loadDiscord();
  loadCleanup();
}
// Settings → Logbook: which flights are saved (applies as soon as it's picked), and removing
// the flights already logged that aren't complete.
document.querySelectorAll('input[name="logbook-keep"]').forEach((r) => r.addEventListener("change", async () => {
  const r2 = await fetch("api/settings", {
    method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ logbook_keep: r.value }),
  }).catch(() => null);
  if (!r2?.ok) { showToast("Couldn't save settings"); loadSettings(); return; }
  settings = await r2.json();
  showToast(r.value === "complete" ? "Only completed flights will be saved" : "All flights will be saved");
}));
// Settings → SayIntentions.AI: whether one of its flights is running, and the developer key.
async function loadSISettings() {
  $("si-key-remove").classList.toggle("hidden", !settings.sayintentions_key_set && !(STANDALONE && settings.sayintentions_account_set));
  $("si-key").placeholder = settings.sayintentions_key_set ? "Developer key saved (paste a new one to replace it)" : "Developer key";
  $("si-account").placeholder = settings.sayintentions_account_set ? "Account key saved (paste a new one to replace it)" : "Account key";
  if (STANDALONE) {  // no flight to show here, only airports
    const missing = [!settings.sayintentions_key_set && "developer key", !settings.sayintentions_account_set && "account key"].filter(Boolean);
    $("si-set-status").textContent = missing.length === 2 ? "" : missing.length ? `Still needed: your ${missing[0]}.` : "Both keys are saved. Tap an airport on the map for its ATIS and frequencies.";
    return;
  }
  let s = null;
  try { s = await (await fetch("api/sayintentions")).json(); } catch { /* offline */ }
  $("si-set-status").textContent = s?.running
    ? `SayIntentions flight running${s.flight?.callsign ? ` (${s.flight.callsign})` : ""}.${s.transcript ? s.comms_error ? ` ${s.comms_error}.` : " Transcript, ATIS and frequencies on." : ""}`
    : "No SayIntentions flight running on this PC right now.";
}
async function saveSIKeys(keys, saved) {
  const r = await fetch("api/settings", { method: "PUT", headers: { "Content-Type": "application/json" },
    body: JSON.stringify(keys) }).catch(() => null);
  if (!r?.ok) { showToast("Couldn't save settings"); return; }
  settings = await r.json();
  $("si-key").value = $("si-account").value = "";
  showToast(saved);
  loadSISettings();
}
$("si-key-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const dev = $("si-key").value.trim(), account = STANDALONE ? $("si-account").value.trim() : "";
  if (!dev && !account) return;
  saveSIKeys({ ...(dev && { sayintentions_dev_key: dev }), ...(account && { sayintentions_account_key: account }) },
    dev && account ? "Keys saved" : dev ? "Developer key saved" : "Account key saved");
});
$("si-key-remove").addEventListener("click", () => saveSIKeys(
  { sayintentions_dev_key: "", ...(STANDALONE && { sayintentions_account_key: "" }) }, STANDALONE ? "Keys removed" : "Developer key removed"));

// Settings → Discord: the flight on your Discord profile (applies as soon as it's switched).
const DISCORD_STATUS = {
  off: "", refused: "Discord didn't accept FSTrack. Switch this off and on to try again.", no_discord: "Waiting for the Discord app on this PC.", connected: "Connected to Discord.",
};
let discordTimer = null;
async function loadDiscord() {
  clearTimeout(discordTimer);
  if (STANDALONE) return;
  let s = null;
  try { const r = await fetch("api/discord"); if (r.ok) s = await r.json(); } catch { /* offline */ }
  $("discord-section").classList.toggle("hidden", !s);
  if (!s) return;
  $("discord-on").checked = !!settings.discord_presence;
  $("discord-status").textContent = DISCORD_STATUS[s.status] || "";
  clearTimeout(discordTimer);
  if (view === "settings" && s.status !== "off") discordTimer = setTimeout(loadDiscord, 3000);
}
$("discord-on").addEventListener("change", async () => {
  const r = await fetch("api/settings", { method: "PUT", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ discord_presence: $("discord-on").checked }) }).catch(() => null);
  if (!r?.ok) showToast("Couldn't save settings");
  else settings = await r.json();
  loadDiscord();
});

async function loadCleanup() {
  if (STANDALONE) return;
  let n = 0;
  try { n = (await (await fetch("api/flights/not-complete")).json()).count || 0; } catch { /* offline */ }
  $("lb-clean").classList.toggle("hidden", !n);
  $("lb-clean-text").textContent = `${n} flight${n === 1 ? "" : "s"} in your logbook ${n === 1 ? "isn't" : "aren't"} complete (an airport shown as ???? or ended early).`;
  $("lb-clean-btn").dataset.n = n;
}
$("lb-clean-btn").addEventListener("click", async () => {
  const n = +$("lb-clean-btn").dataset.n || 0;
  if (!await askConfirm(`Remove ${n} flight${n === 1 ? "" : "s"} that ${n === 1 ? "isn't" : "aren't"} complete from the logbook? This can't be undone.`, "Remove")) return;
  const r = await fetch("api/flights/not-complete", { method: "DELETE" }).catch(() => null);
  if (!r?.ok) { showToast("Couldn't remove the flights"); return; }
  const { deleted } = await r.json();
  showToast(`Removed ${deleted} flight${deleted === 1 ? "" : "s"}`);
  loadCleanup();
  loadLogbook();
});
// Settings → Logbook: the whole logbook as one file. Restoring says what's in the file first.
$("lb-restore").addEventListener("click", () => { $("lb-restore-file").value = ""; $("lb-restore-file").click(); });
$("lb-restore-file").addEventListener("change", async () => {
  const file = $("lb-restore-file").files[0];
  if (!file) return;
  const send = async (query) => {
    const r = await fetch(`api/logbook/restore${query}`, { method: "POST", headers: { "Content-Type": "application/vnd.sqlite3" }, body: file }).catch(() => null);
    const d = r ? await r.json().catch(() => ({})) : {};
    if (!r?.ok) showToast(d.detail || "Couldn't read that file");
    return r?.ok ? d : null;
  };
  const n = (x) => `${fmtInt(x)} flight${x === 1 ? "" : "s"}`;
  $("lb-restore").disabled = true;
  try {
    const d = await send("?check=1");
    if (!d) return;
    const span = d.flights && d.first && d.last ? `, ${shortDate(d.first)} to ${shortDate(d.last)}` : "";
    if (!await askConfirm(`This backup has ${n(d.flights)}${span}. Restoring it replaces your logbook (${
      n(d.now)} now) and hangar. FSTrack first keeps a copy of them in its data folder, under backups.`, "Restore")) return;
    const done = await send("");
    if (!done) return;
    showToast(`Logbook restored: ${n(done.flights)}`);
    loadLogbook();
    loadCleanup();
  } finally { $("lb-restore").disabled = false; }
});
$("settings-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const r = await fetch("api/settings", {
    method: "PUT", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      simbrief_user: $("set-simbrief").value, weight_unit: $("set-weight").value || null,
      ...(STANDALONE ? {} : { vatsim_record: $("set-vatsim-record").checked }),
    }),
  });
  if (!r.ok) { showToast("Couldn't save settings"); return; }
  settings = await r.json();
  $("set-saved").textContent = "Saved";
  setTimeout(() => ($("set-saved").textContent = ""), 2000);
});
$("set-check").addEventListener("click", () => $("version").click());

// ----------------------------------------------------------- phone app
// Inside the FSTrack Android app the page comes from this PC's phone listener: hide what
// only makes sense at the PC (pairing phones, installing FSTrack updates).
const IN_APP = /FSTrackAndroid/.test(navigator.userAgent) || STANDALONE;
$("lb-backup").classList.toggle("hidden", IN_APP);  // the app can't save or pick files
if (IN_APP) document.body.classList.add("in-app");
// In the app: which PC (if any) it's connected to, and switching.
if (window.FSTrackAndroid?.isStandalone) {
  $("app-section").classList.remove("hidden");
  const name = window.FSTrackAndroid.pcName?.() || "your PC";
  $("app-mode").innerHTML = STANDALONE
    ? "Not connected to a PC. Connect to FSTrack on your PC to follow your flight live and see your logbook."
    : `Connected to FSTrack on <b>${esc(name)}</b>.`;
  $("app-connect").textContent = STANDALONE ? "Connect to your PC" : "Connect to another PC";
  $("app-connect").addEventListener("click", () => window.FSTrackAndroid.connectToPc());
  $("app-alone").classList.toggle("hidden", STANDALONE);
  $("app-alone").addEventListener("click", () => window.FSTrackAndroid.useWithoutPc());
  if (window.FSTrackAndroid.checkForUpdates) {  // apps from 0.10.2 on update themselves
    $("app-update-row").classList.remove("hidden");
    $("app-version").textContent = `v${window.FSTrackAndroid.appVersion()}`;
    $("app-update").addEventListener("click", () => window.FSTrackAndroid.checkForUpdates());
  }
  if (window.FSTrackAndroid.testNotifications) {  // apps from 0.20.2 on; with or without a PC, to see what they look like
    $("app-notify-test").addEventListener("click", () => window.FSTrackAndroid.testNotifications());
    $("app-test-row").classList.remove("hidden");
  }
  if (!STANDALONE && window.FSTrackAndroid.notifySettings) {  // apps from 0.20.0 on: flight notifications
    const boxes = [...document.querySelectorAll("[data-notify]")];
    // Also called by the app when Android's permission may have changed.
    window.onAndroidNotify = () => {
      let st;
      try { st = JSON.parse(window.FSTrackAndroid.notifySettings()); } catch { return; }
      for (const b of boxes) b.checked = !!st[b.dataset.notify];
      $("app-notify-off").classList.toggle("hidden", st.allowed || !boxes.some((b) => b.checked));
    };
    for (const b of boxes) b.addEventListener("change", () => {
      window.FSTrackAndroid.setNotify(b.dataset.notify, b.checked);
      window.onAndroidNotify();
    });
    $("app-notify-allow").addEventListener("click", () => window.FSTrackAndroid.allowNotifications());
    $("app-notify").classList.remove("hidden");
    window.onAndroidNotify();
  }
}
let phoneTimer = null;
async function loadPhone() {
  clearTimeout(phoneTimer);
  if (IN_APP) return;
  let st;
  try {
    const r = await fetch("api/phone");
    if (!r.ok) return;  // not at the PC (e.g. a browser on the network): no pairing from here
    st = await r.json();
  } catch { return; }
  $("phone-section").classList.remove("hidden");
  $("phone-on").checked = st.enabled;
  $("phone-body").classList.toggle("hidden", !st.enabled);
  if (st.enabled) {
    $("phone-code").textContent = st.code ? `${st.code.slice(0, 3)} ${st.code.slice(3)}` : "––––––";
    $("phone-expiry").textContent = st.code_expires_in ? `valid for ${Math.ceil(st.code_expires_in / 60)} min` : "";
    $("phone-name").textContent = st.name;
    $("phone-addr").textContent = st.addresses.length ? `${st.addresses[0]}:${st.port}` : "this PC's address";
    const err = st.error || (!st.listening ? "Not listening for phones yet" : null);
    $("phone-error").textContent = err || "";
    $("phone-error").classList.toggle("hidden", !err);
    $("phone-devices").innerHTML = st.devices.length
      ? `<div class="muted small">Paired phones</div>` + st.devices.map((d) => `<div class="row between device">
          <span>${esc(d.name)} <small class="muted">since ${new Date(d.paired_at * 1000).toLocaleDateString()}</small></span>
          <button class="btn danger" data-unpair="${esc(d.id)}" type="button">Remove</button></div>`).join("")
      : `<div class="muted small">No phones paired yet.</div>`;
  }
  // Refresh while Settings is open: a phone pairing shows up, and the code rolls over.
  if (view === "settings") phoneTimer = setTimeout(loadPhone, 5000);
}
async function phoneCall(method, path, body) {
  const r = await fetch(path, { method, headers: { "Content-Type": "application/json" }, body: body && JSON.stringify(body) });
  if (!r.ok) showToast("Couldn't change phone settings");
  loadPhone();
}
$("phone-on").addEventListener("change", (e) => phoneCall("PUT", "api/phone", { enabled: e.target.checked }));
$("phone-newcode").addEventListener("click", () => phoneCall("POST", "api/phone/code"));
$("phone-devices").addEventListener("click", (e) => {
  const id = e.target.dataset?.unpair;
  if (id) phoneCall("DELETE", `api/phone/devices/${encodeURIComponent(id)}`);
});
$("set-datadir").addEventListener("click", () => window.pywebview.api.open_data_dir());

// ------------------------------------------------------------ appearance
// The accent colour (Settings): kept on this device, applied by a script in the page's head.
const ACCENT_KEY = "fstrack.accent";
function markAccent() {
  const cur = (localStorage.getItem(ACCENT_KEY) || "#5CC8F0").toUpperCase();
  document.querySelectorAll("#accent-pick button").forEach((b) => b.setAttribute("aria-checked", String(b.dataset.accent === cur)));
}
$("accent-pick").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-accent]");
  if (!b) return;
  localStorage.setItem(ACCENT_KEY, b.dataset.accent);
  document.documentElement.style.setProperty("--accent", b.dataset.accent);
  markAccent();
  renderPages(true);
});
markAccent();
