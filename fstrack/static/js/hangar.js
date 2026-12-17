// Aircraft photos and the hangar page.
"use strict";

// ---------------------------------------------------------- aircraft photos
// Photos of real aircraft by registration, from Planespotters.net's public photo API. Asked for by
// this page (not the FSTrack server) and shown straight from Planespotters, always with the
// photographer's name and a link to the photo's page there.
const PHOTO_API = "https://api.planespotters.net/pub/photos/reg/";
const photoKnown = new Map();  // registration -> { src, link, by } or null (no photo)
const photoAsks = new Map();  // registration -> Promise of the same
const normReg = (r) => (r || "").trim().toUpperCase();
const validReg = (r) => /^[A-Z0-9][A-Z0-9-]{1,9}$/.test(r);

function aircraftPhoto(reg) {
  reg = normReg(reg);
  if (!validReg(reg)) return Promise.resolve(null);
  if (photoKnown.has(reg)) return Promise.resolve(photoKnown.get(reg));
  if (!photoAsks.has(reg)) {
    photoAsks.set(reg, fetch(PHOTO_API + encodeURIComponent(reg))
      .then((r) => {
        if (r.ok) return r.json();
        if (r.status === 404) return null;
        throw new Error(`HTTP ${r.status}`);  // blocked or down: not remembered, asked again next time
      })
      .then((d) => {
        const p = d?.photos?.[0];
        const photo = p && (p.thumbnail_large?.src || p.thumbnail?.src)
          ? { src: p.thumbnail_large?.src || p.thumbnail.src, link: p.link, by: p.photographer || "" } : null;
        photoKnown.set(reg, photo);
        return photo;
      })
      .catch(() => false)  // offline or refused: shown as unavailable, asked again next time
      .finally(() => photoAsks.delete(reg)));
  }
  return photoAsks.get(reg);
}

function photoInner(reg, photo, kind) {
  if (!photo) {
    const r = normReg(reg);
    const msg = !validReg(r) ? "No registration" : photo === false ? "Photo unavailable" : `No photo of ${esc(r)} yet`;
    return `<div class="ph-none">${acIcon(kind)}<span>${msg}</span></div>`;
  }
  const link = /^https:\/\//.test(photo.link || "") ? photo.link : "https://www.planespotters.net/";
  return `<img src="${esc(photo.src)}" alt="${esc(normReg(reg))}" loading="lazy" referrerpolicy="no-referrer">
    <a class="photo-credit" href="${esc(link)}" target="_blank" rel="noopener">© ${esc(photo.by || "Photographer")} · Planespotters.net</a>`;
}
// A photo box for `reg`: drawn at once when the photo is known, else filled in by fillPhotos().
function photoBox(reg, kind, cls = "") {
  reg = normReg(reg);
  const known = photoKnown.has(reg) || !validReg(reg);
  const empty = known && !photoKnown.get(reg);
  return `<div class="ac-photo ${cls}${known ? "" : " loading"}${empty ? " empty" : ""}" data-reg="${esc(reg)}" data-kind="${esc(kind || "")}">${
    known ? photoInner(reg, photoKnown.get(reg) ?? null, kind) : ""}</div>`;
}
function fillPhotos(root) {
  root.querySelectorAll(".ac-photo.loading").forEach((el) => {
    aircraftPhoto(el.dataset.reg).then((photo) => {
      if (!el.isConnected) return;
      el.classList.remove("loading");
      el.classList.toggle("empty", !photo);
      el.innerHTML = photoInner(el.dataset.reg, photo, el.dataset.kind || null);
    });
  });
}

// ------------------------------------------------------------------ hangar
// Every aircraft you've flown, from the logbook: the sims report an ICAO type code (B738) or, for
// some MSFS aircraft, the model's title. Known codes get their full name and kind.
const AC_KIND = { jet: "Airliner", rj: "Regional jet", bizjet: "Business jet", tprop: "Turboprop", piston: "Piston", twin: "Piston twin", heli: "Helicopter", mil: "Military" };
const AC_TYPES = {
  A318: ["Airbus A318", "jet"], A319: ["Airbus A319", "jet"], A320: ["Airbus A320", "jet"], A321: ["Airbus A321", "jet"],
  A19N: ["Airbus A319neo", "jet"], A20N: ["Airbus A320neo", "jet"], A21N: ["Airbus A321neo", "jet"],
  A306: ["Airbus A300-600", "jet"], A310: ["Airbus A310", "jet"], A332: ["Airbus A330-200", "jet"], A333: ["Airbus A330-300", "jet"],
  A339: ["Airbus A330-900neo", "jet"], A359: ["Airbus A350-900", "jet"], A35K: ["Airbus A350-1000", "jet"], A388: ["Airbus A380-800", "jet"],
  BCS1: ["Airbus A220-100", "jet"], BCS3: ["Airbus A220-300", "jet"],
  B736: ["Boeing 737-600", "jet"], B737: ["Boeing 737-700", "jet"], B738: ["Boeing 737-800", "jet"], B739: ["Boeing 737-900", "jet"],
  B37M: ["Boeing 737 MAX 7", "jet"], B38M: ["Boeing 737 MAX 8", "jet"], B39M: ["Boeing 737 MAX 9", "jet"], B3XM: ["Boeing 737 MAX 10", "jet"],
  B744: ["Boeing 747-400", "jet"], B748: ["Boeing 747-8", "jet"], B752: ["Boeing 757-200", "jet"], B753: ["Boeing 757-300", "jet"],
  B762: ["Boeing 767-200", "jet"], B763: ["Boeing 767-300", "jet"], B764: ["Boeing 767-400", "jet"],
  B772: ["Boeing 777-200", "jet"], B77L: ["Boeing 777-200LR", "jet"], B773: ["Boeing 777-300", "jet"], B77W: ["Boeing 777-300ER", "jet"],
  B778: ["Boeing 777-8", "jet"], B779: ["Boeing 777-9", "jet"], B788: ["Boeing 787-8", "jet"], B789: ["Boeing 787-9", "jet"], B78X: ["Boeing 787-10", "jet"],
  B712: ["Boeing 717-200", "jet"], MD11: ["McDonnell Douglas MD-11", "jet"], MD82: ["McDonnell Douglas MD-82", "jet"],
  MD83: ["McDonnell Douglas MD-83", "jet"], MD88: ["McDonnell Douglas MD-88", "jet"], DC10: ["McDonnell Douglas DC-10", "jet"],
  CONC: ["Concorde", "jet"], F100: ["Fokker 100", "jet"], F70: ["Fokker 70", "jet"], B461: ["BAe 146-100", "rj"], B462: ["BAe 146-200", "rj"],
  B463: ["BAe 146-300", "rj"], RJ85: ["Avro RJ85", "rj"], RJ1H: ["Avro RJ100", "rj"],
  CRJ2: ["Bombardier CRJ200", "rj"], CRJ5: ["Bombardier CRJ550", "rj"], CRJ7: ["Bombardier CRJ700", "rj"], CRJ9: ["Bombardier CRJ900", "rj"],
  CRJX: ["Bombardier CRJ1000", "rj"], E170: ["Embraer E170", "rj"], E175: ["Embraer E175", "rj"], E190: ["Embraer E190", "rj"],
  E195: ["Embraer E195", "rj"], E290: ["Embraer E190-E2", "rj"], E295: ["Embraer E195-E2", "rj"], E145: ["Embraer ERJ-145", "rj"],
  AT43: ["ATR 42-300", "tprop"], AT45: ["ATR 42-500", "tprop"], AT46: ["ATR 42-600", "tprop"], AT72: ["ATR 72", "tprop"], AT76: ["ATR 72-600", "tprop"],
  DH8A: ["Dash 8-100", "tprop"], DH8C: ["Dash 8-300", "tprop"], DH8D: ["Dash 8-400", "tprop"], SF34: ["Saab 340", "tprop"],
  DHC6: ["DHC-6 Twin Otter", "tprop"], DHC2: ["DHC-2 Beaver", "piston"], DHC3: ["DHC-3 Otter", "tprop"], C208: ["Cessna 208 Caravan", "tprop"],
  PC12: ["Pilatus PC-12", "tprop"], PC6T: ["Pilatus PC-6 Porter", "tprop"], KODI: ["Daher Kodiak 100", "tprop"],
  TBM7: ["Daher TBM 700", "tprop"], TBM8: ["Daher TBM 850", "tprop"], TBM9: ["Daher TBM 930", "tprop"],
  BE9L: ["Beechcraft King Air C90", "tprop"], BE20: ["Beechcraft King Air 200", "tprop"], B350: ["Beechcraft King Air 350", "tprop"],
  C25A: ["Cessna Citation CJ2", "bizjet"], C25B: ["Cessna Citation CJ3", "bizjet"], C25C: ["Cessna Citation CJ4", "bizjet"],
  C510: ["Cessna Citation Mustang", "bizjet"], C525: ["Cessna CitationJet", "bizjet"], C560: ["Cessna Citation V", "bizjet"],
  C680: ["Cessna Citation Sovereign", "bizjet"], C68A: ["Cessna Citation Latitude", "bizjet"], C700: ["Cessna Citation Longitude", "bizjet"],
  C750: ["Cessna Citation X", "bizjet"], SF50: ["Cirrus Vision Jet", "bizjet"], HDJT: ["HondaJet", "bizjet"], E50P: ["Embraer Phenom 100", "bizjet"],
  E55P: ["Embraer Phenom 300", "bizjet"], CL35: ["Challenger 350", "bizjet"], CL60: ["Challenger 650", "bizjet"],
  GLF4: ["Gulfstream G450", "bizjet"], GLF5: ["Gulfstream G550", "bizjet"], GLF6: ["Gulfstream G650", "bizjet"], GLEX: ["Global Express", "bizjet"],
  LJ35: ["Learjet 35", "bizjet"], LJ45: ["Learjet 45", "bizjet"], LJ75: ["Learjet 75", "bizjet"], PC24: ["Pilatus PC-24", "bizjet"],
  C150: ["Cessna 150", "piston"], C152: ["Cessna 152", "piston"], C172: ["Cessna 172 Skyhawk", "piston"], C182: ["Cessna 182 Skylane", "piston"],
  C206: ["Cessna 206", "piston"], C210: ["Cessna 210", "piston"], C310: ["Cessna 310", "twin"], C337: ["Cessna 337 Skymaster", "twin"],
  P28A: ["Piper PA-28 Cherokee", "piston"], P28B: ["Piper PA-28 Dakota", "piston"], P28R: ["Piper PA-28R Arrow", "piston"],
  PA18: ["Piper PA-18 Super Cub", "piston"], J3: ["Piper J-3 Cub", "piston"], PA44: ["Piper PA-44 Seminole", "twin"],
  PA34: ["Piper PA-34 Seneca", "twin"], P46T: ["Piper M600", "tprop"], PA46: ["Piper PA-46 Malibu", "piston"],
  SR20: ["Cirrus SR20", "piston"], SR22: ["Cirrus SR22", "piston"], S22T: ["Cirrus SR22T", "piston"],
  DA40: ["Diamond DA40", "piston"], DA42: ["Diamond DA42", "twin"], DA62: ["Diamond DA62", "twin"], DV20: ["Diamond DA20", "piston"],
  BE33: ["Beechcraft Bonanza F33", "piston"], BE35: ["Beechcraft Bonanza V35", "piston"], BE36: ["Beechcraft Bonanza G36", "piston"],
  BE58: ["Beechcraft Baron 58", "twin"], BE18: ["Beechcraft Model 18", "twin"], M20P: ["Mooney M20", "piston"], M20T: ["Mooney M20 Turbo", "piston"],
  XCUB: ["CubCrafters XCub", "piston"], NXCB: ["CubCrafters NX Cub", "piston"], VL3: ["JMB VL3", "piston"], ICON: ["Icon A5", "piston"],
  CAP1: ["CAP 10", "piston"], E300: ["Extra 300", "piston"], E330: ["Extra 330", "piston"], PTS2: ["Pitts S-2", "piston"],
  DC3: ["Douglas DC-3", "twin"], DC6: ["Douglas DC-6", "twin"], JU52: ["Junkers Ju 52", "twin"], SPIT: ["Supermarine Spitfire", "mil"],
  P51: ["P-51 Mustang", "mil"], C130: ["Lockheed C-130 Hercules", "mil"], C17: ["Boeing C-17 Globemaster", "mil"], A400: ["Airbus A400M", "mil"],
  F18: ["F/A-18 Hornet", "mil"], FA18: ["F/A-18 Hornet", "mil"], EUFI: ["Eurofighter Typhoon", "mil"],
  EC35: ["Airbus H135", "heli"], EC45: ["Airbus H145", "heli"], AS50: ["Airbus H125", "heli"], H160: ["Airbus H160", "heli"],
  B06: ["Bell 206 JetRanger", "heli"], B407: ["Bell 407", "heli"], B412: ["Bell 412", "heli"], R22: ["Robinson R22", "heli"],
  R44: ["Robinson R44", "heli"], R66: ["Robinson R66", "heli"], S76: ["Sikorsky S-76", "heli"], UH1: ["Bell UH-1 Huey", "heli"],
};
const AC_ICON = {
  plane: `<path d="M21 16v-2l-8-5V3.5a1.5 1.5 0 0 0-3 0V9l-8 5v2l8-2.5V19l-2 1.5V22l3.5-1 3.5 1v-1.5L13 19v-5.5z"/>`,
  small: `<path d="M11 3h2v5h8v2.2l-8 1.3V18l3 1.5V21h-8v-1.5l3-1.5v-6.5l-8-1.3V8h8z"/>`,
  heli: `<path d="M3 5h18v1.6H13v1.6c3 .4 5 2.4 5 5.3 0 2-1.2 3.3-3.2 3.3h-.8v1.5h4v1.6H6v-1.6h4v-1.5H9.2C7.2 16.8 6 15.5 6 13.5c0-2.9 2-4.9 5-5.3V6.6H3z"/>`,
};
const acIcon = (kind) => `<svg viewBox="0 0 24 24" aria-hidden="true" class="${["heli", "piston", "twin", "tprop"].includes(kind) ? "" : "tilt"}">${kind === "heli" ? AC_ICON.heli : ["piston", "twin", "tprop"].includes(kind) ? AC_ICON.small : AC_ICON.plane}</svg>`;

// What the logbook's aircraft name means: { code, name, kind } (kind null when unknown).
function acInfo(raw) {
  const s = (raw || "").trim();
  if (!s) return { code: "", name: "Unknown aircraft", kind: null };
  const known = AC_TYPES[s.toUpperCase()];
  if (known) return { code: s.toUpperCase(), name: known[0], kind: known[1] };
  return { code: /^[A-Z0-9]{2,4}$/i.test(s) ? s.toUpperCase() : "", name: s, kind: null };
}

// Smooth / Normal / Firm / Hard, by how fast the aircraft was sinking at touchdown.
const RATINGS = [["smooth", "Smooth", 150], ["normal", "Normal", 300], ["firm", "Firm", 600], ["hard", "Hard", Infinity]];
const rateOf = (vs) => RATINGS.find(([, , max]) => Math.abs(vs) < max);

// One aircraft's figures from its flights (newest first).
function acStats(flights) {
  const done = flights.filter((f) => f.status !== "active");
  const rates = done.map((f) => f.landing_vs_fpm).filter((v) => v != null);
  const quality = Object.fromEntries(RATINGS.map(([k]) => [k, 0]));
  for (const v of rates) quality[rateOf(v)[0]]++;
  return {
    flights: done.length,
    hours: done.reduce((a, f) => a + blockSecs(f), 0) / 3600,
    nm: done.reduce((a, f) => a + (f.distance_nm || 0), 0),
    avg: rates.length ? rates.reduce((a, v) => a + v, 0) / rates.length : null,
    best: rates.length ? rates.reduce((a, v) => (Math.abs(v) < Math.abs(a) ? v : a)) : null,
    quality, landings: rates.length,
    last: flights[0] || null,
    first: flights[flights.length - 1] || null,
    sims: [...new Set(flights.map((f) => simName(f.sim)).filter(Boolean))],
  };
}

const HG_SORT_KEY = "fstrack.hangarSort";
let hangarSort = localStorage.getItem(HG_SORT_KEY) || "hours";
let hangarSel = null;  // the aircraft open in the hangar (its logbook name), or null for all of them
let hangarCur = null;  // the aircraft in the sim when the hangar was last drawn

const currentAircraft = () => (lastSnapshot?.telemetry?.aircraft || "").trim();

function hangarGroups() {
  const groups = new Map();
  for (const f of flightsCache) {
    const key = (f.aircraft || "").trim();
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(f);
  }
  const cur = currentAircraft();
  if (cur && !groups.has(cur)) groups.set(cur, []);  // in the sim now, not flown yet
  for (const a of hangarCache) if (!groups.has(a.aircraft)) groups.set(a.aircraft, []);
  const curReg = normReg(lastSnapshot?.telemetry?.registration);
  return [...groups].map(([key, flights]) => {
    const own = hangarCache.filter((a) => a.aircraft === key);
    // The registrations flown, newest first, then those added; the one in the sim now comes first.
    const regs = [...new Set([...(key === cur && curReg ? [curReg] : []), ...flights.map((f) => normReg(f.registration)),
      ...own.map((a) => a.registration)].filter(Boolean))];
    return { key, info: acInfo(key), stats: acStats(flights), flights, regs, own };
  });
}

function qualityBar(q, total) {
  if (!total) return `<div class="ac-quality"></div>`;
  return `<div class="ac-quality" title="${RATINGS.map(([k, label]) => `${label} ${q[k]}`).join(" · ")}">${
    RATINGS.filter(([k]) => q[k]).map(([k]) => `<i class="${k}" style="flex:${q[k]}"></i>`).join("")}</div>`;
}

function renderHangar() {
  if (view !== "hangar") return;
  hangarCur = currentAircraft();
  const groups = hangarGroups();
  const sel = hangarSel != null && groups.find((g) => g.key === hangarSel);
  $("hangar-list").classList.toggle("hidden", !!sel);
  $("hangar-detail").classList.toggle("hidden", !sel);
  if (sel) { renderAircraft(sel); return; }

  const total = groups.reduce((a, g) => a + g.stats.hours, 0);
  $("hg-kicker").textContent = `${Math.max(groups.length, hangarCache.length)} aircraft · ${total.toFixed(1)} hours`;
  document.querySelectorAll("#hg-sort button").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.sort === hangarSort)));
  const by = {
    hours: (a, b) => b.stats.hours - a.stats.hours,
    recent: (a, b) => (flightStart(b.stats.last || {}) || 0) - (flightStart(a.stats.last || {}) || 0),
    name: (a, b) => a.info.name.localeCompare(b.info.name),
  }[hangarSort];
  groups.sort((a, b) => (b.key === hangarCur) - (a.key === hangarCur) || by(a, b));
  $("hg-grid").classList.toggle("solo", groups.length === 1);  // one aircraft gets the whole page
  $("hg-grid").innerHTML = groups.length ? groups.map(({ key, info, stats, regs, own }) => {
    const name = own.length === 1 ? own[0].name : own.length > 1 ? `${own.length} aircraft` : "";
    const now = key && key === hangarCur;
    const last = stats.last;
    return `<div class="ac-card${now ? " now" : ""}" role="button" tabindex="0" data-ac="${esc(key)}" aria-label="${esc(info.name)}">
      ${photoBox(regs[0], info.kind, "cover")}
      <div class="ac-body"><div class="ac-top"><span class="ac-icon">${acIcon(info.kind)}</span>
        <div class="ac-id">${info.code || regs[0] ? `<span class="ac-code">${esc([info.code, regs[0]].filter(Boolean).join(" · "))}</span>` : ""}<span class="ac-kind">${esc([AC_KIND[info.kind] || "Aircraft", name].filter(Boolean).join(" · "))}</span></div>
        ${now ? `<span class="rating live">In the sim</span>` : ""}</div>
      <h3 class="ac-name">${esc(info.name)}</h3>
      <dl class="ac-stats">
        <div><dt>Hours</dt><dd>${stats.hours.toFixed(1)}</dd></div>
        <div><dt>Flights</dt><dd>${stats.flights}</dd></div>
        <div><dt>Distance</dt><dd>${fmtInt(stats.nm)}<small> nm</small></dd></div>
        <div><dt>Landing</dt><dd class="${lrClass(stats.avg)}">${stats.avg != null ? minus(Math.round(stats.avg)) : "—"}</dd></div>
      </dl>
      ${qualityBar(stats.quality, stats.landings)}
      <div class="ac-foot"><span>${last ? `Last flown ${shortDate(flightStart(last))} · ${esc(last.dep_ident || "????")} → ${esc(last.arr_ident || "????")}` : "Not flown yet"}</span>
        <span>${esc(stats.sims.join(" · "))}</span></div></div>
    </div>`;
  }).join("") : `<div class="panel-card hg-empty"><h2>Your hangar is empty</h2>
      <p class="muted">Every aircraft you fly shows up here with its hours, flights and landings, as soon as FSTrack logs a flight in it. You can also add your aircraft yourself.</p></div>`;
  fillPhotos($("hg-grid"));
}

function renderAircraft({ key, info, stats, flights, regs, own }) {
  const done = flights.filter((f) => f.status !== "active");
  // Hours by month, the last 6
  const now = new Date();
  const months = Array.from({ length: 6 }, (_, i) => new Date(now.getFullYear(), now.getMonth() - 5 + i, 1));
  const hours = months.map((m, i) => {
    const end = i < 5 ? months[i + 1] : new Date(now.getFullYear(), now.getMonth() + 1, 1);
    return done.filter((f) => flightStart(f) * 1000 >= m && flightStart(f) * 1000 < end).reduce((a, f) => a + blockSecs(f), 0) / 3600;
  });
  const top = Math.max(...hours, 0.1);
  // Routes and airports
  const routes = new Map(), airports = new Map();
  for (const f of done) {
    const r = `${f.dep_ident || "????"} → ${f.arr_ident || "????"}`;
    const e = routes.get(r) || { n: 0, h: 0 };
    routes.set(r, { n: e.n + 1, h: e.h + blockSecs(f) / 3600 });
    for (const a of [f.dep_ident, f.arr_ident]) if (a) airports.set(a, (airports.get(a) || 0) + 1);
  }
  const topRoutes = [...routes].sort((a, b) => b[1].n - a[1].n || b[1].h - a[1].h).slice(0, 5);
  const topAirports = [...airports].sort((a, b) => b[1] - a[1]).slice(0, 12);
  const now_ = key && key === hangarCur;
  const recent = flights.slice(0, 10);
  const curReg = now_ ? normReg(lastSnapshot?.telemetry?.registration) : "";
  // Each aircraft of this type; flights logged without a registration are one of them.
  const tails = [...regs, ...(own.some((a) => !a.registration) ? [""] : [])].map((r) => {
    const fl = done.filter((f) => normReg(f.registration) === r);
    return { reg: r, entry: own.find((a) => a.registration === r), n: fl.length, h: fl.reduce((a, f) => a + blockSecs(f), 0) / 3600,
      last: flights.find((f) => normReg(f.registration) === r) };
  });

  $("hangar-detail").innerHTML = `
    <button class="linkbtn back" id="hg-back" type="button">← Hangar</button>
    <header class="page-head">
      <div class="ac-hero">
        <span class="ac-icon lg">${acIcon(info.kind)}</span>
        <div class="ph-text">
          <span class="ph-kicker">${[info.code, AC_KIND[info.kind], stats.sims.join(" · ")].filter(Boolean).map(esc).join(" · ")}</span>
          <h1>${esc(info.name)}</h1>
          <span class="ph-sub">${stats.first ? `First flown ${shortDate(flightStart(stats.first))} · last flown ${shortDate(flightStart(stats.last))}` : "Not flown yet"}${now_ ? ` · <span class="accent-text">in the sim now</span>` : ""}</span>
        </div>
      </div>
      <div class="row wrap">${own.length ? `<button class="btn lg" id="hg-edit" type="button">${own.length > 1 ? "Change type" : "Edit"}</button>` : ""}
        ${flights.length ? `<button class="btn lg" id="hg-logbook" type="button">Show in logbook</button>` : ""}</div>
    </header>
    ${regs.length ? photoBox(regs[0], info.kind, "hero") : ""}

    <section class="tiles">
      ${tile("Flight time", `${stats.hours.toFixed(1)}<small> h</small>`, stats.flights ? `${fmtMins((stats.hours * 60) / stats.flights)} per flight on average` : "")}
      ${tile("Flights", fmtInt(stats.flights), `${airports.size} airport${airports.size === 1 ? "" : "s"} visited`)}
      ${tile("Distance flown", `${fmtInt(stats.nm)}<small> nm</small>`, stats.nm ? `≈ ${(stats.nm / AROUND_EARTH_NM).toFixed(1)} × around the Earth` : "")}
      ${tile("Avg touchdown rate", stats.avg != null ? `${minus(Math.round(stats.avg))}<small> fpm</small>` : "—",
        stats.best != null ? `Best: ${fpmText(stats.best)}` : "No landings yet", stats.best != null ? "good" : "")}
    </section>

    <div class="cols">
      <section class="panel-card grow2">
        <div class="pc-head"><h2>Hours by month</h2><span class="muted small">Last 6 months</span></div>
        <div class="bars">${months.map((m, i) => `<div class="${i === 5 ? "cur" : ""}">
          <span class="v">${hours[i] >= 10 ? Math.round(hours[i]) : hours[i].toFixed(1)}</span>
          <i style="height:${Math.round((hours[i] / top) * 100)}%"></i>
          <span class="m">${m.toLocaleDateString(undefined, { month: "short" })}</span></div>`).join("")}</div>
      </section>
      <section class="panel-card grow1">
        <div class="pc-head"><h2>Landings</h2><span class="muted small">${stats.landings} rated</span></div>
        <div class="most">${RATINGS.map(([k, label]) => `<div>
          <div class="row between"><span><span class="rating ${k === "normal" ? "" : k}">${label}</span></span><span>${stats.quality[k]}</span></div>
          <div class="bar q-${k}"><i style="width:${stats.landings ? Math.max(stats.quality[k] ? 2 : 0, (stats.quality[k] / stats.landings) * 100) : 0}%"></i></div></div>`).join("")}</div>
      </section>
    </div>

    <div class="cols">
      <section class="panel-card grow1">
        <h2>Top routes</h2>
        <div class="kvlist plain">${topRoutes.length ? topRoutes.map(([r, e]) => `<div><span class="mono">${esc(r)}</span>
          <span>${e.n} × · ${e.h.toFixed(1)} h</span></div>`).join("") : `<p class="muted small">No completed flights yet.</p>`}</div>
      </section>
      <section class="panel-card grow1">
        <div class="pc-head"><h2>Airports</h2><span class="muted small">${airports.size} visited</span></div>
        <div class="apt-chips">${topAirports.length ? topAirports.map(([a, n]) => `<span class="apt-chip"><b>${esc(a)}</b>${n}</span>`).join("")
          : `<p class="muted small">None yet.</p>`}</div>
      </section>
    </div>

    ${tails.length ? `<section class="panel-card">
      <div class="pc-head"><h2>Your aircraft</h2><button class="linkbtn" id="hg-add-tail" type="button">Add another</button></div>
      <div class="tails">${tails.map((x) => `<div class="tail">
        ${photoBox(x.reg, info.kind, "thumb")}
        <div class="tail-text"><b class="${x.reg ? "mono" : ""}">${esc(x.reg || "No registration")}</b>${x.entry?.name ? `<span>${esc(x.entry.name)}</span>` : ""}${x.reg === curReg ? ` <span class="rating live">In the sim</span>` : ""}
          <span class="muted small">${x.n} flight${x.n === 1 ? "" : "s"} · ${x.h.toFixed(1)} h${x.last ? ` · last ${shortDate(flightStart(x.last))}` : ""}</span></div>
        ${x.entry ? `<div class="tail-acts"><button class="linkbtn" type="button" data-edit="${esc(x.reg)}" aria-label="Edit ${esc(x.reg || "the one with no registration")}">Edit</button>
          ${x.entry.flights ? "" : `<button class="linkbtn" type="button" data-remove="${esc(x.reg)}" aria-label="Remove ${esc(x.reg || "the one with no registration")}">Remove</button>`}</div>` : ""}
      </div>`).join("")}</div>
    </section>` : ""}

    ${recent.length ? `<section class="panel-card flush">
      <div class="pc-head table-head"><h2>Recent flights</h2>${flights.length > recent.length ? `<button class="linkbtn" id="hg-all" type="button">All ${flights.length} in the logbook</button>` : ""}</div>
      <div class="hscroll"><table class="ftable"><thead><tr><th>Date</th><th>Route</th><th>Aircraft</th><th>Simulator</th><th class="num">Block</th>
        <th class="num">Distance</th><th class="num">Touchdown</th><th>Landing</th></tr></thead>
        <tbody id="hg-flights">${recent.map(flightRow).join("")}</tbody></table></div>
    </section>` : ""}`;

  fillPhotos($("hangar-detail"));
  $("hg-back").onclick = () => { hangarSel = null; renderHangar(); $("v-hangar").scrollTop = 0; };
  const toLogbook = () => { lb.ac = key; lb.q = ""; lb.sim = ""; lb.days = 0; lb.page = 0; $("lb-q").value = ""; setView("logbook"); };
  if ($("hg-logbook")) $("hg-logbook").onclick = toLogbook;
  if ($("hg-all")) $("hg-all").onclick = toLogbook;
  if ($("hg-edit")) $("hg-edit").onclick = () => editAircraft(own.length > 1 ? { aircraft: key, all: own.length } : own[0]);
  if ($("hg-add-tail")) $("hg-add-tail").onclick = () => editAircraft(null, key);
  $("hangar-detail").querySelectorAll("[data-edit]").forEach((b) => (b.onclick = () => editAircraft(own.find((a) => a.registration === b.dataset.edit))));
  $("hangar-detail").querySelectorAll("[data-remove]").forEach((b) => (b.onclick = () => removeAircraft(own.find((a) => a.registration === b.dataset.remove))));
  $("hg-flights")?.addEventListener("click", (e) => {
    const tr = e.target.closest("tr[data-id]");
    if (tr) showFlight(+tr.dataset.id);
  });
}

// Adding an aircraft (a null; type fills in its type), changing one, or the type of all of one type ({ aircraft, all: how many }).
let acEditing = null;
const acTitle = (a) => [acInfo(a.aircraft).code || a.aircraft || "Unknown aircraft", a.registration].filter(Boolean).join(" · ");
// "Boeing 737-800" typed out is the type B738.
const typeCode = (s) => {
  const q = s.trim().toLowerCase();
  return Object.keys(AC_TYPES).find((k) => k.toLowerCase() === q || AC_TYPES[k][0].toLowerCase() === q) || s.trim();
};
function editAircraft(a, type = "") {
  acEditing = a;
  if (!$("aircraft-types").children.length) $("aircraft-types").innerHTML = Object.entries(AC_TYPES).map(([k, [n]]) => `<option value="${k}">${esc(n)}</option>`).join("");
  const all = a?.all;
  $("aircraft-title").textContent = all ? "Change type" : a ? "Edit aircraft" : "Add aircraft";
  $("aircraft-text").textContent = all ? `Changes all ${all} of your ${acInfo(a.aircraft).name} aircraft, and the flights logged in them. Their registrations stay the same.`
    : a?.flights ? `${fmtInt(a.flights)} flight${a.flights === 1 ? "" : "s"} in your logbook will change too.` : "";
  $("aircraft-text").classList.toggle("hidden", !$("aircraft-text").textContent);
  $("aircraft-type").value = a ? a.aircraft : type;
  $("aircraft-reg").value = a?.registration || "";
  $("aircraft-name").value = a?.name || "";
  for (const id of ["aircraft-reg-row", "aircraft-name-row"]) $(id).classList.toggle("hidden", !!all);
  $("aircraft-remember").checked = true;
  $("aircraft-remember-row").classList.toggle("hidden", !(a && a.aircraft && (all || a.flights)));
  $("aircraft-remember-text").textContent = a ? `Log later flights this way too, when the sim calls the aircraft ${acTitle(a)}` : "";
  $("aircraft-ok").textContent = a ? "Save" : "Add";
  $("aircraft-error").classList.add("hidden");
  showTypeName();
  $("aircraft-modal").classList.remove("hidden");
  $("aircraft-type").focus();
}
function showTypeName() {
  const code = typeCode($("aircraft-type").value), known = AC_TYPES[code];
  $("aircraft-type-name").textContent = known ? `${code} · ${known[0]}` : "The ICAO code (B738, A20N, C172) if you know it.";
}
$("aircraft-type").addEventListener("input", showTypeName);
const closeAircraft = () => $("aircraft-modal").classList.add("hidden");
$("aircraft-cancel").addEventListener("click", closeAircraft);
$("aircraft-modal").addEventListener("keydown", (e) => { if (e.key === "Escape") closeAircraft(); });
$("aircraft-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const a = acEditing, to = { aircraft: typeCode($("aircraft-type").value) };
  if (!a?.all) Object.assign(to, { registration: $("aircraft-reg").value, name: $("aircraft-name").value });
  const from = a && { aircraft: a.aircraft, ...(a.all ? {} : { registration: a.registration }) };
  const send = (merge) => fetch("api/hangar", { method: a ? "PUT" : "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify(a ? { from, to, remember: $("aircraft-remember").checked, merge } : to) }).catch(() => null);
  $("aircraft-ok").disabled = true;
  let r = await send(false), d = r ? await r.json().catch(() => ({})) : {};
  $("aircraft-ok").disabled = false;
  if (a && r?.status === 409) {
    if (!await askConfirm(`${d.detail} Put them together as one aircraft? Their flights can't be told apart again afterwards.`, "Put together")) return;
    r = await send(true);
    d = r ? await r.json().catch(() => ({})) : {};
  }
  if (!r?.ok) {
    $("aircraft-error").textContent = d.detail || "Couldn't save the aircraft";
    $("aircraft-error").classList.remove("hidden");
    return;
  }
  closeAircraft();
  showToast(a ? "Aircraft saved" : `${acTitle(d)} added to your hangar`);
  if (hangarSel != null || !a) hangarSel = d.aircraft;
  loadLogbook();
});
async function removeAircraft(a) {
  if (!a || !await askConfirm(`Remove ${acTitle(a)} from your hangar?`, "Remove")) return;
  const r = await fetch(`api/hangar?${new URLSearchParams({ aircraft: a.aircraft, registration: a.registration })}`, { method: "DELETE" }).catch(() => null);
  if (!r?.ok) { showToast((await r?.json().catch(() => null))?.detail || "Couldn't remove the aircraft"); return; }
  showToast("Aircraft removed");
  loadLogbook();
}
$("hg-add").addEventListener("click", () => editAircraft(null));

function openAircraftCard(e) {
  if (e.target.closest("a")) return;  // the photo credit opens Planespotters
  if (e.type === "keydown" && e.key !== "Enter" && e.key !== " ") return;
  const card = e.target.closest(".ac-card");
  if (!card) return;
  e.preventDefault();
  hangarSel = card.dataset.ac;
  renderHangar();
  $("v-hangar").scrollTop = 0;
}
$("hg-grid").addEventListener("click", openAircraftCard);
$("hg-grid").addEventListener("keydown", openAircraftCard);
$("hg-sort").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-sort]");
  if (!b) return;
  hangarSort = b.dataset.sort;
  localStorage.setItem(HG_SORT_KEY, hangarSort);
  renderHangar();
});
