// Switching between pages and map views, and the cards over the map.
"use strict";

// ------------------------------------------------------------------ views
// Pages (dashboard, live flight, logbook, settings) cover the map; the map views (live map,
// flight plan, a logbook flight) show it, with the sidebar folded away behind a handle.
const VIEWS = ["dashboard", "live", "map", "atc", "plan", "logbook", "hangar", "logflight", "settings"];
const MAP_VIEWS = new Set(["map", "plan", "logflight"]);
const PAGE_KEY = "fstrack.page";
let view = null;
const logLayer = L.layerGroup().addTo(map);
map.createPane("loglanding").style.zIndex = 685;
map.getPane("loglanding").style.pointerEvents = "none";
let flightFrom = "logbook";  // the page a logbook flight was opened from: its back link goes there
document.querySelectorAll(".tab").forEach((b) => b.addEventListener("click", () => {
  if (b.dataset.view === "hangar") hangarSel = null;  // the tab opens the whole hangar
  setView(b.dataset.view);
}));
document.addEventListener("click", (e) => {
  const go = e.target instanceof Element ? e.target.closest("[data-goto]") : null;
  if (go) setView(go.dataset.goto);
});
// On the map views the menu is a strip of icons; the handle beside it opens it to show the names,
// and the cards and panels on the map move over to make room. It stays as you left it.
const NAV_KEY = "fstrack.navOpen";
const navWidth = () => (document.body.classList.contains("nav-open") ? 236 : 64);
function setNav(open) {
  document.body.classList.toggle("nav-open", open);
  localStorage.setItem(NAV_KEY, open ? "1" : "");
  $("nav-handle").setAttribute("aria-expanded", String(open));
  $("nav-handle").setAttribute("aria-label", open ? "Close menu" : "Open menu");
}
$("nav-handle").addEventListener("click", () => setNav(!document.body.classList.contains("nav-open")));
setNav(localStorage.getItem(NAV_KEY) === "1");
document.querySelectorAll("#sidebar .tab").forEach((b) => { b.title = (b.querySelector(".long") || b.querySelector("span")).textContent; });
function setView(v) {
  view = v;
  document.body.dataset.view = v;  // lets the phone layout hide map buttons behind panels
  document.body.classList.toggle("mapview", MAP_VIEWS.has(v));
  if (MAP_VIEWS.has(v)) $(v === "map" ? "livecards" : "sidecards").append($("airportcard"));
  const tab = v === "logflight" ? flightFrom : v;
  document.querySelectorAll(".tab").forEach((b) => b.classList.toggle("active", b.dataset.view === tab));
  for (const id of VIEWS) $(`v-${id}`).classList.toggle("hidden", v !== id);
  if (v !== "map") closeTrafficCard();  // its card is on the live map
  if (v !== "logflight") { logLayer.clearLayers(); selected = null; setMini($("detail"), false); }
  // The loaded plan's route shows everywhere except a logbook flight, which draws its own plan.
  if (v === "logflight") map.removeLayer(planLayer); else planLayer.addTo(map);
  // Nor the live flight's landing rate, which could be taken for that flight's.
  map.getPane("landing").classList.toggle("hide-live", v === "logflight");
  if (v === "logbook" || v === "dashboard" || v === "hangar") loadLogbook();
  if (v === "dashboard" || v === "live") renderPages(true);
  if (v === "plan") renderPlanView(true);
  if (v === "settings") { loadSettings(); loadPhone(); }
  if (v === "atc") { renderSI(); $("si-comms").scrollTop = $("si-comms").scrollHeight; }
  if (v === "atc" || v === "map") pollSI();
  if (v !== "logflight") localStorage.setItem(PAGE_KEY, v);
}

// The cards over the map can be minimized to one line. They stay that way until they're opened up
// again (or closed), also when another aircraft or airport is picked meanwhile. Your own flight card
// is always there, so it's remembered for the next time FSTrack starts too.
const FC_MINI_KEY = "fstrack.cardMini";
function setMini(card, on) {
  card.classList.toggle("mini", on);
  if (card.id === "flightcard") localStorage.setItem(FC_MINI_KEY, on ? "1" : "");
  const b = card.querySelector(".minbtn");
  if (!b) return;  // the logbook flight's panel, before one has been opened
  b.title = on ? "Show" : "Minimize";
  b.setAttribute("aria-label", b.title);
  b.setAttribute("aria-expanded", String(!on));
}
document.addEventListener("click", (e) => {
  const b = e.target.closest(".minbtn");
  if (b) { const card = b.closest(".card"); setMini(card, !card.classList.contains("mini")); return; }
  // Minimized, the whole line opens it.
  const line = e.target.closest(".mini .fc-top, .mini .panel-title");
  if (line && !e.target.closest("button")) setMini(line.closest(".card"), false);
});
setMini($("flightcard"), localStorage.getItem(FC_MINI_KEY) === "1");

// The flight card's tabs (flight details, instruments): the one last picked stays picked.
const FC_TAB_KEY = "fstrack.cardTab";
function showCardTab(pane) {
  document.querySelectorAll("#flightcard .fc-tab").forEach((b) => b.classList.toggle("active", b.dataset.pane === pane));
  $("fc-pane-flight").classList.toggle("hidden", pane !== "flight");
  $("fc-pane-inst").classList.toggle("hidden", pane !== "inst");
  localStorage.setItem(FC_TAB_KEY, pane);
}
document.querySelectorAll("#flightcard .fc-tab").forEach((b) => b.addEventListener("click", () => showCardTab(b.dataset.pane)));
showCardTab(localStorage.getItem(FC_TAB_KEY) === "inst" ? "inst" : "flight");

$("follow").addEventListener("click", () => {
  follow = !follow;
  $("follow").classList.toggle("on", follow);
  if (follow && planeMarker) map.panTo(planeMarker.getLatLng());
});
map.on("dragstart", () => { if (view === "map" && follow) { follow = false; $("follow").classList.remove("on"); } });
