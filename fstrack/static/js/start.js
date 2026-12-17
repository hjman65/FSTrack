// Last, once everything above is there: outside links, then the first page and the live feed.
"use strict";

// ------------------------------------------------------------ desktop app
// In FSTrack's own window (pywebview) and in the Android app, web links open in the normal browser.
const inDesktopApp = () => !!(window.pywebview?.api?.open_url || window.FSTrackAndroid);
function openExternal(url) {
  if (window.pywebview?.api?.open_url) window.pywebview.api.open_url(url);
  else if (window.FSTrackAndroid) window.FSTrackAndroid.openUrl(url);
  else window.open(url, "_blank", "noopener");
}
document.addEventListener("click", (e) => {
  const a = e.target instanceof Element ? e.target.closest("a[href]") : null;
  if (!a || !inDesktopApp()) return;
  const url = new URL(a.getAttribute("href"), location.href);
  if (url.origin !== location.origin) { e.preventDefault(); openExternal(url.href); }
});
window.addEventListener("pywebviewready", () => {
  document.body.classList.add("desktop-app");
  $("set-datadir").classList.remove("hidden");
});

// Overlays switched on in a previous session were added before their handlers existed: start them now.
for (const layer of [radarGroup, metarLayer, sigmetLayer, vatsimLayer, atcLayer]) {
  if (map.hasLayer(layer)) map.fire("overlayadd", { layer, name: "" });
}

// The page last open (a phone starts on the map; without a PC only the map, plan and settings work).
{
  const saved = localStorage.getItem(PAGE_KEY);
  const allowed = STANDALONE ? ["map", "plan", "settings"] : VIEWS.filter((v) => v !== "logflight");
  setView(allowed.includes(saved) ? saved : STANDALONE || IN_APP ? "map" : "dashboard");
}

pollSI();  // the ATC tab, if it's running
loadSettings();
if (STANDALONE) {
  // No live feed: ask the phone now and then (it reports no sim, plus any SimBrief plan).
  const tick = async () => { try { render(await (await fetch("api/status")).json()); } catch { /* retry */ } };
  tick();
  setInterval(tick, 5000);
} else connect();
