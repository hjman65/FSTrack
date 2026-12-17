// The live feed from FSTrack, messages and updates.
"use strict";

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
      !await askConfirm("A flight is in progress. Updating restarts FSTrack, which ends the current flight " +
                        "(it is kept in the logbook as incomplete). Update anyway?", "Update")) return;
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
