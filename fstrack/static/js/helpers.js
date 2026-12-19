// Small helpers, and the stand-in for the server when the phone has no PC.
"use strict";

// ---------------------------------------------------------------- helpers
const $ = (id) => document.getElementById(id);

// The Android app without a PC: the page comes from the app itself, and /api is answered on
// the phone (fstrack/standalone.py). The app can't see request bodies, so they travel in a header.
const STANDALONE = !!window.FSTrackAndroid?.isStandalone?.();
if (STANDALONE) {
  document.documentElement.classList.add("standalone");
  const realFetch = window.fetch.bind(window);
  window.fetch = (url, opts = {}) => {
    if (opts.body != null && typeof url === "string" && url.startsWith("api/")) {
      const { body, ...rest } = opts;
      opts = { ...rest, headers: { ...(rest.headers || {}), "X-FSTrack-Body": encodeURIComponent(body) } };
    }
    return realFetch(url, opts);
  };
}
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const fmtInt = (n) => (n == null ? "—" : Math.round(n).toLocaleString());
const pad = (n) => String(n).padStart(2, "0");
// Asks in the page itself: the Android app's WebView doesn't show the browser's confirm() boxes.
function askConfirm(text, okLabel = "OK") {
  return new Promise((resolve) => {
    $("confirm-text").textContent = text;
    $("confirm-ok").textContent = okLabel;
    $("confirm-modal").classList.remove("hidden");
    const done = (answer) => {
      $("confirm-modal").classList.add("hidden");
      $("confirm-ok").onclick = $("confirm-cancel").onclick = $("confirm-modal").onclick = null;
      resolve(answer);
    };
    $("confirm-ok").onclick = () => done(true);
    $("confirm-cancel").onclick = () => done(false);
    $("confirm-modal").onclick = (e) => { if (e.target === $("confirm-modal")) done(false); };
  });
}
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
// Peak load factor at touchdown: up to 1.3 G is smooth, 1.6 G and over is hard.
const gClass = (g) => (g == null ? "" : g < 1.3 ? "lr-good" : g < 1.6 ? "lr-ok" : "lr-hard");
const gText = (g) => (g == null ? "—" : `${Number(g).toFixed(2)} G`);
// Landing rate, with the touchdown G after it when there is one.
const landingHtml = (vs, g) => vs == null ? "—"
  : `<span class="${lrClass(vs)}">${lrText(vs)}</span>${g != null ? ` · <span class="${gClass(g)}">${gText(g)}</span>` : ""}`;
const PHASE_LABEL = { idle: "No flight", taxi_out: "Taxi out", airborne: "Airborne", landed: "Landed" };
// POST (JSON in and out) for a button: the answer, or null after a toast saying why it failed
// (the server's reason when it gives one, else `failed`).
async function postJson(url, body, failed) {
  const r = await fetch(url, { method: "POST", ...(body !== undefined && { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }) })
    .catch(() => null);
  const d = r ? await r.json().catch(() => ({})) : {};
  if (r?.ok) return d;
  showToast(d.detail || failed);
  return null;
}
