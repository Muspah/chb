"use strict";

/**
 * Vanilla JS-frontend (geen build-stap nodig, build-instruction.md §6). Kaart + zoekfunctie zijn
 * altijd actief; bewerkingsknoppen verschijnen enkel na een succesvolle GET /api/me met
 * authenticated=true.
 */

const state = {
  me: { authenticated: false, name: null, email: null },
  stopPlaceTypes: [], // [{code, label}], zie loadStopPlaceTypes()
  stopsById: new Map(), // id -> props uit decodeMapRow
  map: null,
  mapReady: null, // Promise: kaartstijl en modus-iconen geladen, bronnen klaar voor setData
  movedMarker: null, // versleepbare marker tijdens "Locatie verplaatsen"
  movingId: null, // id van de halte die verplaatst wordt (haar stip is dan verborgen)
  moveEnded: null, // herstelt de knop als de verplaatsmodus eindigt
  selectedStopId: null,
  lastDetail: null, // laatst gerenderde StopDetail/-history, voor herrenderen bij taalwissel
  lastHistory: null,
  pickCallback: null, // actief tijdens "kies een halte via zoeken/kaart"-modus
  merge: { active: false, sourceId: null, targetId: null },
  group: { active: false, pickedIds: [] },
  mapLayer: "all", // kaartmenu: all | review (nog niet nagekeken) | split ("Plaats, Halte" nog niet door een curator gedaan)
  splitTodo: null, // Set van StopPlace-id's voor mapLayer "split", null = nog niet geladen
  showDisabled: false, // "Toon uitgeschakelde haltes"-toggle
  hideModeless: true, // "Verberg haltes zonder modus"-toggle (FLAG_MODELESS), standaard aan
  reviewCounts: { modeMismatches: 0, duplicateQuays: 0, uicConflicts: 0, identifierConflicts: 0, streetView: 0, locationSuspects: 0, sourceSpread: 0 }, // tellers op de rapportenknop
  identifierSchemes: null, // chb.identifier_scheme, eenmaal geladen (curator)
};

function getCookie(name) {
  const match = document.cookie.match("(^|;)\\s*" + name + "\\s*=\\s*([^;]+)");
  return match ? decodeURIComponent(match.pop()) : null;
}

async function apiFetch(url, options = {}) {
  const method = (options.method || "GET").toUpperCase();
  // UI-taal: de server kiest er de haltenaam mee (chb.quay_names/stop_names, issue #2).
  const headers = Object.assign({ "Accept-Language": getLang() }, options.headers);
  if (method !== "GET" && method !== "HEAD") {
    const token = getCookie("XSRF-TOKEN");
    if (token) headers["X-XSRF-TOKEN"] = token;
    if (options.body && !headers["Content-Type"]) headers["Content-Type"] = "application/json";
  }
  let response;
  try {
    response = await fetch(url, Object.assign({}, options, { headers, credentials: "same-origin" }));
  } catch (e) {
    throw new Error(t("error.network")); // "Failed to fetch" is onvertaald en zegt de curator niets
  }
  if (response.ok && options.method && options.method !== "GET") refreshReviewCounts();
  if (response.status === 204) return null;
  if (!response.ok) {
    let body = null;
    try {
      body = await response.json();
    } catch (ignored) { /* geen JSON-body (bv. 401 van HttpStatusEntryPoint) */ }
    if (response.status === 401) sessionExpired();
    // statusText is leeg op HTTP/2, dus bij een ontbrekende servermelding een vertaalde per status.
    const message = response.status === 401 || response.status === 403 || !(body && body.message)
      ? httpStatusMessage(response.status)
      : body.message;
    const error = new Error(message);
    error.status = response.status;
    // Door de database geweigerde curator-actie: SQLSTATE (UC001 = dubbele naam, ...), betrokken
    // id's en het id waar de curator wel moet zijn (bv. de quay achter een wrapper).
    error.code = body && body.code || null;
    error.detail = body && body.detail || null;
    error.targetId = body && body.targetId != null ? body.targetId : null;
    throw error;
  }
  const contentType = response.headers.get("content-type") || "";
  if (contentType.includes("application/json")) return response.json();
  const location = response.headers.get("Location");
  return location ? { id: Number(location.split("/").pop()) } : null;
}

/**
 * Toont een geweigerde actie in een foutveld. Heeft de weigering een {@code targetId} (bv. "wijzig de
 * quay" bij een wrapper), dan komt er een knop bij die er rechtstreeks naartoe navigeert i.p.v. enkel
 * de kale melding te tonen. De technische detail (betrokken id's) staat als tooltip.
 */
function showActionError(el, e) {
  el.textContent = e.message;
  el.title = e.detail || "";
  if (e.targetId != null) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "secondary";
    button.textContent = t("error.goTo", { id: e.targetId });
    button.addEventListener("click", () => {
      closeDialog();
      selectStop(e.targetId);
    });
    el.append(" ", button);
  }
}

function httpStatusMessage(status) {
  if (status === 401 || status === 403 || status === 404) return t("error.http" + status);
  return t("error.httpStatus", { status });
}

// Sessie verlopen: terug naar de anonieme weergave, zodat de bewerkknoppen verdwijnen en de
// inloglink weer verschijnt.
function sessionExpired() {
  if (!state.me.authenticated) return;
  state.me = { ...state.me, authenticated: false, curator: false, name: null, email: null };
  renderAuthArea();
  document.getElementById("toolbar").hidden = true;
  if (!document.getElementById("panel").hidden && state.lastDetail) {
    state.lastHistory = null;
    renderPanel(state.lastDetail, null);
  }
}

/**
 * Melding voor acties zonder eigen foutveld. Een balk i.p.v. alert(): een mislukte kaartlading
 * bij elke pan zou anders een reeks blokkerende pop-ups geven.
 */
function showError(e) {
  const toast = document.getElementById("error-toast");
  toast.textContent = (e && e.message) || t("error.unexpected");
  toast.hidden = false;
  clearTimeout(showError.handle);
  showError.handle = setTimeout(() => { toast.hidden = true; }, 8000);
}

// Centrale vangnet: elke niet-opgevangen fout (selectStop, loadStops, zoeken, dialogen, ...) wordt zichtbaar.
window.addEventListener("unhandledrejection", (event) => showError(event.reason));

/** Voor acties zonder eigen foutveld: fout als melding i.p.v. een onafgehandelde promise-rejection. */
async function guarded(action) {
  try {
    await action();
  } catch (e) {
    showError(e);
  }
}

// --- Auth ---------------------------------------------------------------

async function loadMe() {
  state.me = await apiFetch("/api/me");
  renderAuthArea();
  renderBuildInfo();
  document.getElementById("toolbar").hidden = !state.me.curator;
  if (state.me.curator) refreshReviewCounts();
}

// Gedeployde build, subtiel linksonder op de kaart; linkt naar de GitHub Actions-run.
function renderBuildInfo() {
  const el = document.getElementById("build-info");
  if (!state.me.commit) return;
  el.textContent = `${state.me.commit} · build ${state.me.run}`;
  if (/^\d+$/.test(state.me.run)) el.href = `https://github.com/Muspah/chb/actions/runs/${state.me.run}`;
  el.hidden = false;
}

// --- StopPlaceType (NeTEx StopTypeEnumeration, chb.stop_place_type) -----

async function loadStopPlaceTypes() {
  state.stopPlaceTypes = await apiFetch("/api/stop-place-types");
}

// Vertaling primair uit de vaste STOP_TYPE_LABELS-lijst (i18n.js); enkel een code die daar niet
// in staat (bv. een toekomstige DB-uitbreiding) valt terug op de rauwe, Nederlandse API-label
// (chb.stop_place_type.label_nl) — zie i18n-scopekeuze in Claude/CLAUDE.md.
function stopTypeLabel(code) {
  if (!code) return t("stopType.none");
  return translatedStopTypeLabel(code) || state.stopPlaceTypes.find((opt) => opt.code === code)?.label || code;
}

// allowEmpty: "leeg = groeperingsknoop" is een geldige keuze (synthetische koepelknopen zonder
// eigen instapfunctie, zie ontwerpbeslissing 1 in Claude/CLAUDE.md).
function stopTypeOptionsHtml(selectedCode, allowEmpty) {
  const emptyOption = allowEmpty
    ? `<option value=""${!selectedCode ? " selected" : ""}>${escapeHtml(t("stopType.emptyOption"))}</option>`
    : "";
  const options = state.stopPlaceTypes.map((opt) => {
    const label = translatedStopTypeLabel(opt.code) || opt.label;
    return `<option value="${escapeHtml(opt.code)}"${opt.code === selectedCode ? " selected" : ""}>${escapeHtml(label)}</option>`;
  }).join("");
  return emptyOption + options;
}

function renderAuthArea() {
  const userInfo = document.getElementById("user-info");
  const loginLink = document.getElementById("login-link");
  const logoutForm = document.getElementById("logout-form");
  if (state.me.authenticated) {
    userInfo.hidden = false;
    userInfo.textContent = state.me.name || state.me.email || t("auth.signedIn");
    loginLink.hidden = true;
    logoutForm.hidden = false;
  } else {
    userInfo.hidden = true;
    loginLink.hidden = false;
    logoutForm.hidden = true;
  }
}

// Via de header en niet als formulierveld: de SPA-preset verwacht in een veld een gemaskeerd token,
// de cookie bevat het ruwe token (gaf een 403).
function wireLogout() {
  document.getElementById("logout-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const response = await fetch("/logout", {
      method: "POST",
      headers: { "X-XSRF-TOKEN": getCookie("XSRF-TOKEN") || "" },
      credentials: "same-origin",
    });
    if (response.ok) location.assign("/");
    else alert(t("auth.signOutFailed"));
  });
}

// --- Taal -----------------------------------------------------------------

function applyLangSwitchUi() {
  document.getElementById("lang-current").textContent = getLang().toUpperCase();
  document.querySelectorAll(".lang-btn").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.lang === getLang());
  });
}

// Herrendert alles wat al zichtbaar staat met tekst in de vorige taal. Een open dialoog wordt
// gewoon gesloten (die is altijd een kortstondige actie-flow, niet de moeite om te heropbouwen);
// het detailpaneel wordt herrenderd vanuit de laatst opgehaalde data (state.lastDetail/-History),
// dus zonder extra netwerkverkeer.
function refreshDynamicUiForLangChange() {
  applyLangSwitchUi();
  applyMapLayerUi();
  applyViewToggleUi();
  renderReviewCounts();
  if (state.group.active) updateGroupStatus();
  if (state.merge.active) renderMergeStatus();
  // Haltenamen hangen van de taal af: kaart en paneel opnieuw ophalen.
  loadStops();
  if (!document.getElementById("panel").hidden && state.lastDetail) {
    selectStop(state.lastDetail.id);
  }
  closeDialog();
}

function wireLangSwitch() {
  document.querySelectorAll(".lang-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.getElementById("lang-menu").open = false;
      if (btn.dataset.lang === getLang()) return;
      setLang(btn.dataset.lang);
      applyStaticTranslations(document);
      refreshDynamicUiForLangChange();
    });
  });
}

// --- Kaart & haltes -------------------------------------------------------

const DEFAULT_VIEW = { lat: 50.85, lon: 4.35, zoom: 8 }; // centrum België
const VIEW_STORAGE_KEY = "chb-map-view";
const MAX_ZOOM = 19;
// Zoomniveau dat de kaart minstens aanneemt zodra een specifieke halte geopend wordt (zie
// selectStop) — diep genoeg om individuele haltes te kunnen onderscheiden.
const DETAIL_ZOOM = MAX_ZOOM - 3;

function parseViewFromHash() {
  // Formaat #zoom/lat/lon — dezelfde conventie als bv. openstreetmap.org, zodat de URL een
  // gewone, deelbare permalink is (build-instruction.md-uitbreiding: positie delen via URL).
  // Zoom mag decimalen hebben (MapLibre zoomt traploos); oude links met een geheel getal blijven werken.
  const match = location.hash.match(/^#(\d+(?:\.\d+)?)\/(-?\d+(?:\.\d+)?)\/(-?\d+(?:\.\d+)?)$/);
  if (!match) return null;
  return { zoom: Number(match[1]), lat: Number(match[2]), lon: Number(match[3]) };
}

function loadStoredView() {
  try {
    const raw = localStorage.getItem(VIEW_STORAGE_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch (e) {
    return null;
  }
}

function initialView() {
  // De URL-hash is de primaire, deelbare bron. localStorage is enkel het vangnet voor de
  // Entra ID-login-redirect: die is een volledige serverside-redirect naar "/" (geen fragment
  // wordt ooit meegestuurd naar de server, dus die kan een hash sowieso niet doorgeven), dus
  // zonder dit vangnet zou de kaart na inloggen terugvallen op de standaardpositie.
  return parseViewFromHash() || loadStoredView() || DEFAULT_VIEW;
}

function persistView(map) {
  const center = map.getCenter();
  const view = {
    zoom: urlZoom(map.getZoom()),
    lat: Math.round(center.lat * 100000) / 100000,
    lon: Math.round(center.lng * 100000) / 100000,
  };
  // Via het URL-object i.p.v. een kale hash-string, zodat een bestaande querystring (bv.
  // ?layer=review) behouden blijft in plaats van overschreven te worden.
  const url = new URL(location.href);
  url.hash = `${view.zoom}/${view.lat}/${view.lon}`;
  history.replaceState(null, "", url);
  try {
    localStorage.setItem(VIEW_STORAGE_KEY, JSON.stringify(view));
  } catch (e) { /* bv. privénavigatie zonder opslag toegestaan — dan geen vangnet, verder onschadelijk */ }
}

// --- Kaartlaag (menu "Kaart"), ook persistent (zelfde aanpak als de kaartpositie) ---

const MAP_LAYERS = ["all", "review", "split"];
const MAP_LAYER_STORAGE_KEY = "chb-map-layer";

function initialMapLayer() {
  const params = new URL(location.href).searchParams;
  let layer = params.get("layer");
  if (!layer && params.get("unreviewed") === "1") layer = "review"; // oude gedeelde links
  try {
    layer = layer || localStorage.getItem(MAP_LAYER_STORAGE_KEY);
  } catch (e) { /* geen vangnet, verder onschadelijk */ }
  return MAP_LAYERS.includes(layer) ? layer : "all";
}

function persistMapLayer(layer) {
  const url = new URL(location.href);
  url.searchParams.delete("unreviewed");
  if (layer === "all") url.searchParams.delete("layer");
  else url.searchParams.set("layer", layer);
  history.replaceState(null, "", url);
  try {
    localStorage.setItem(MAP_LAYER_STORAGE_KEY, layer);
  } catch (e) { /* geen vangnet, verder onschadelijk */ }
}

// --- Weergavetoggles (menu "Weergave"): ?param=1/0 in de URL gaat voor op localStorage, anders de standaard.
function initialFlag(param, storageKey, fallback) {
  const url = new URL(location.href);
  if (url.searchParams.has(param)) return url.searchParams.get(param) === "1";
  try {
    const stored = localStorage.getItem(storageKey);
    return stored === null ? fallback : stored === "1";
  } catch (e) {
    return fallback;
  }
}

// Enkel een afwijking van de standaard komt in de URL.
function persistFlag(param, storageKey, value, fallback) {
  const url = new URL(location.href);
  if (value !== fallback) url.searchParams.set(param, value ? "1" : "0");
  else url.searchParams.delete(param);
  history.replaceState(null, "", url);
  try {
    localStorage.setItem(storageKey, value ? "1" : "0");
  } catch (e) { /* geen vangnet, verder onschadelijk */ }
}

// MapLibre (WebGL) i.p.v. Leaflet + markercluster: ~92K punten als DOM-markers kostten ~2 s per herlading
// en clusters verborgen de haltes op landsniveau. Nu twee GeoJSON-bronnen (punten, vlakken) en een paar
// lagen; geen clusters. MapLibre-zoom = URL-zoom - 1 (512- i.p.v. 256-pixeltegels), zie mapZoom/urlZoom.
const STOP_COLOR = "#2a78d6";
const GROUP_COLOR = "#eb6834"; // curated groepering; een wrapper is visueel gewoon één halte = blauw
const GROUP_LINE_COLOR = "#a3401a"; // rand van een monomodal vlak: donkerder dan de vulling, subtieler dan een general
const DISABLED_COLOR = "#8a94a3";
// Modus-iconen vanaf dit (MapLibre-)zoomniveau, daaronder enkel gekleurde stippen.
const ICON_MIN_ZOOM = mapZoom(14);
const EMPTY = { type: "FeatureCollection", features: [] };
// Klein op landsniveau, op detailniveau zo groot als de vroegere 18px-markers.
const DOT_RADIUS = ["interpolate", ["linear"], ["zoom"], 6, 1.5, 10, 2.5, ICON_MIN_ZOOM - 1, 5, ICON_MIN_ZOOM, 9];
// "Enkel nog te bekijken": weinig stippen die je uitgezoomd moet terugvinden, dus groter op lage zoom.
const DOT_STROKE = ["interpolate", ["linear"], ["zoom"], 9, 0, 12, 1.5];
const TODO_DOT_RADIUS = ["interpolate", ["linear"], ["zoom"], 6, 4, 10, 5, ICON_MIN_ZOOM - 1, 6, ICON_MIN_ZOOM, 9];

function mapZoom(urlZoom) {
  return urlZoom - 1;
}

function urlZoom(mapZoomLevel) {
  return Math.round((mapZoomLevel + 1) * 100) / 100;
}

function initMap() {
  const view = initialView();
  state.map = new maplibregl.Map({
    container: "map",
    center: [view.lon, view.lat],
    zoom: mapZoom(view.zoom),
    maxZoom: mapZoom(MAX_ZOOM),
    dragRotate: false,
    pitchWithRotate: false,
    touchPitch: false,
    style: {
      version: 8,
      sources: {
        osm: {
          type: "raster",
          tiles: ["https://tile.openstreetmap.org/{z}/{x}/{y}.png"],
          tileSize: 256,
          maxzoom: 19,
          attribution: t("map.attribution"),
        },
        areas: { type: "geojson", data: EMPTY },
        stops: { type: "geojson", data: EMPTY },
      },
      layers: [
        { id: "osm", type: "raster", source: "osm" },
        // Vlakken van gegroepeerde StopPlaces (onder de quay-stippen); aanklikbaar = de groep selecteren.
        // Monomodal: duidelijk ingevuld, dunne donkere rand; general (multimodaal): licht vlak, dikke oranje rand.
        { id: "area-fill", type: "fill", source: "areas", minzoom: 11, paint: { "fill-color": GROUP_COLOR, "fill-opacity": ["case", IS_GENERAL, 0.12, 0.4] } },
        { id: "area-line", type: "line", source: "areas", minzoom: 11, paint: {
          "line-color": ["case", IS_GENERAL, GROUP_COLOR, GROUP_LINE_COLOR],
          "line-width": ["case", IS_GENERAL, 3, 1],
        } },
        {
          id: "stop-dot",
          type: "circle",
          source: "stops",
          paint: {
            "circle-radius": DOT_RADIUS,
            "circle-color": ["match", ["get", "k"], "g", GROUP_COLOR, "d", DISABLED_COLOR, STOP_COLOR],
            "circle-opacity": ["match", ["get", "k"], "d", 0.55, 1],
            // Witte rand: de stip blijft opvallen op elke ondergrond (beige land, groen park, blauw water).
            "circle-stroke-color": "#ffffff",
            "circle-stroke-width": DOT_STROKE,
          },
        },
        {
          id: "stop-icon",
          type: "symbol",
          source: "stops",
          minzoom: ICON_MIN_ZOOM,
          filter: ["has", "icon"],
          layout: { "icon-image": ["get", "icon"], "icon-allow-overlap": true, "icon-ignore-placement": true },
        },
      ],
    },
  });
  state.map.addControl(new maplibregl.NavigationControl({ showCompass: false }), "top-left");
  state.mapReady = new Promise((resolve) => state.map.once("load", resolve)).then(loadModeIcons);
  // Raster-OSM-tegels zijn enkel scherp op gehele zoomniveaus; MapLibre zoomt traploos, dus na elke
  // zoom (wiel, knijpen, fitBounds) terugveren naar het dichtstbijzijnde gehele niveau (à la Leaflets zoomSnap).
  // Uitgesteld en enkel als de kaart stilstaat: een terugveer-animatie die door scrollen onderbroken wordt,
  // mag niet meteen een nieuwe starten (dat vocht met de wiel-handler en bevroor de kaart).
  let snapTimer;
  state.map.on("zoomend", (e) => {
    clearTimeout(snapTimer);
    if (e.snap) return;
    snapTimer = setTimeout(() => {
      const zoom = state.map.getZoom();
      const snapped = Math.round(zoom);
      if (!state.map.isMoving() && Math.abs(zoom - snapped) > 0.01) {
        state.map.easeTo({ zoom: snapped, duration: 150 }, { snap: true });
      }
    }, 250);
  });
  state.map.on("moveend", () => persistView(state.map));
  state.map.on("click", onMapClick);
  wireMapHover();
}

// De modus-iconen (MODE_ICONS en STATION_ICONS, wit) als afbeeldingen voor de stop-icon-laag.
function loadModeIcons() {
  const ratio = Math.max(1, Math.round(window.devicePixelRatio || 1));
  const icons = [
    ...Object.entries(MODE_ICONS).map(([mode, paths]) => ["mode-" + mode, paths]),
    ...Object.entries(STATION_ICONS).map(([mode, paths]) => ["station-" + mode, paths]),
  ];
  return Promise.all(icons.map(([name, paths]) => new Promise((resolve) => {
    const size = 12 * ratio;
    const svg = svgIcon(paths, size, 2.5).replace('stroke="currentColor"', 'stroke="#ffffff"')
      .replace("<svg ", '<svg xmlns="http://www.w3.org/2000/svg" ');
    const img = new Image(size, size);
    img.onload = () => {
      state.map.addImage(name, img, { pixelRatio: ratio });
      resolve();
    };
    img.onerror = resolve; // geen icoon is geen ramp, de stip blijft
    img.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
  })));
}

// Wat onder de cursor ligt: stippen gaan voor vlakken (een quay ligt in het vlak van zijn groep).
function stopsAt(point) {
  const box = [[point.x - 4, point.y - 4], [point.x + 4, point.y + 4]];
  const dots = state.map.queryRenderedFeatures(box, { layers: ["stop-dot"] });
  const hits = dots.length ? dots : state.map.queryRenderedFeatures(point, { layers: ["area-fill"] });
  return [...new Set(hits.map((f) => f.properties.id))];
}

function onMapClick(e) {
  if (state.movedMarker) return; // verplaatsmodus, zie clearMovedMarker
  const ids = stopsAt(e.point);
  if (ids.length === 0) {
    if (!document.getElementById("panel").hidden) closePanel();
    return;
  }
  if (ids.length === 1) {
    onMarkerClick(ids[0]);
    return;
  }
  // Meerdere haltes onder de klik: ver uitgezoomd eerst inzoomen, van dichtbij (exact overlappende
  // haltes, bv. twee bronfeeds op één paal) een keuzelijstje zodat elke halte bereikbaar blijft.
  if (state.map.getZoom() < mapZoom(DETAIL_ZOOM)) {
    state.map.easeTo({ center: e.lngLat, zoom: Math.min(state.map.getZoom() + 2, mapZoom(DETAIL_ZOOM)) });
    return;
  }
  showStopChoices(e.lngLat, ids);
}

function showStopChoices(lngLat, ids) {
  const list = document.createElement("ul");
  list.className = "map-choices";
  const popup = new maplibregl.Popup({ maxWidth: "320px" }).setLngLat(lngLat).setDOMContent(list);
  for (const id of ids.slice(0, 20)) {
    const props = state.stopsById.get(id);
    const button = document.createElement("button");
    button.type = "button";
    button.innerHTML = (props ? modeIcon(props.transportMode, 14, 2) : "") + `<span>${escapeHtml(pickLabel(id))}</span>`;
    button.addEventListener("click", () => {
      popup.remove();
      onMarkerClick(id);
    });
    const li = document.createElement("li");
    li.appendChild(button);
    list.appendChild(li);
  }
  popup.addTo(state.map);
}

function stopTooltip(props) {
  if (props.ring) return stopName(props);
  const label = props.publicCode ? `${stopName(props)} (${props.publicCode})` : stopName(props);
  return props.disabledAt ? `${label} — ${t("map.disabledSince", { date: formatTimestamp(props.disabledAt) })}` : label;
}

function wireMapHover() {
  const tooltip = new maplibregl.Popup({ closeButton: false, closeOnClick: false, className: "map-tooltip", offset: 10 });
  let shown = null;
  state.map.on("mousemove", (e) => {
    const ids = state.movedMarker ? [] : stopsAt(e.point); // geen tooltip in de verplaatsmodus
    state.map.getCanvas().style.cursor = ids.length ? "pointer" : "";
    const id = ids.length ? ids[0] : null;
    if (id === shown) {
      if (id != null) tooltip.setLngLat(e.lngLat);
      return;
    }
    shown = id;
    const props = id != null ? state.stopsById.get(id) : null;
    if (!props) {
      tooltip.remove();
      return;
    }
    const text = stopTooltip(props) + (ids.length > 1 ? ` (+${ids.length - 1})` : "");
    tooltip.setLngLat(e.lngLat).setText(text).addTo(state.map);
  });
  state.map.getCanvas().addEventListener("mouseleave", () => {
    shown = null;
    tooltip.remove();
  });
}

// Eén rij uit /api/stops (StopViewerRepository.findMapRows) -> de props die de rest van de kaart gebruikt.
// extra: bij een vlak de ring, bij een quay van een vlak het id van dat vlak (root).
function decodeMapRow([id, lon, lat, name, publicCode, parentId, transportMode, disabledAt, kind, flags, extra]) {
  return {
    id, lon, lat, name, publicCode, parentId, transportMode, disabledAt, flags,
    ring: kind === "q" ? undefined : extra,
    root: kind === "q" ? extra : undefined,
    isQuay: kind === "q",
    isWrapper: kind === "w",
    isSynthetic: kind === "g",
  };
}

function stopName(props) {
  return props.name || t("map.stopFallbackName", { id: props.id });
}

// Twee quays op dezelfde plek (De Lijn bus + tram, ndov#76) hebben dezelfde naam: in de keuzetekst staat
// geen icoon, dus daar onderscheidt de modus ze. Niet in de tooltip: daar staat de echte naam, de marker toont het icoon.
// De perroncode staat er wel bij, net als in de tooltip.
function pickLabel(id) {
  const props = state.stopsById.get(id);
  if (!props) return id;
  const extra = [props.publicCode, props.isQuay && props.transportMode].filter(Boolean).join(" · ");
  return extra ? `${stopName(props)} (${extra})` : stopName(props);
}

// Enkel nog voor de versleepbare marker van "Locatie verplaatsen" (zie movedMarker).
function stopMarkerElement(props) {
  const color = props.isSynthetic && !props.isWrapper && !props.isQuay ? GROUP_COLOR : STOP_COLOR;
  const el = document.createElement("div");
  el.className = props.disabledAt ? "stop-marker stop-marker-disabled" : "stop-marker";
  el.innerHTML = `<span style="background:${color}">${modeIcon(props.transportMode, 12, 2.5)}</span>`;
  return el;
}

function ringBounds(ring) {
  return ring.reduce((b, p) => b.extend(p), new maplibregl.LngLatBounds(ring[0], ring[0]));
}

// Een trage eerdere aanvraag mag het nieuwere beeld niet overschrijven (issue #17).
let loadStopsGeneration = 0;

// Vlaggen per rij, zie StopViewerRepository.FLAG_*.
const FLAG_DISABLED = 1;
const FLAG_REVIEWED = 2;
const FLAG_MODELESS = 4;
const FLAG_STATION = 8;
const FLAG_GENERAL = 16;
const IS_GENERAL = [">=", ["%", ["get", "f"], FLAG_GENERAL * 2], FLAG_GENERAL];

async function loadStops({ quiet = false } = {}) {
  // Altijd de volledige set (~92K, compact) met vlaggen: de server cachet hem en de browser hervalideert
  // met de ETag, dus zonder wijziging is dit een 304 zonder body. "Enkel nog te bekijken" en "toon
  // uitgeschakelde" filtert de kaart zelf (applyMapFilter): wisselen vraagt niets op.
  const mine = ++loadStopsGeneration;
  const doneLoading = showMapLoading(mine, quiet);
  let data;
  try {
    [data] = await Promise.all([apiFetch("/api/stops"), state.mapReady]);
  } catch (e) {
    doneLoading();
    throw e;
  }
  if (mine !== loadStopsGeneration) return;
  state.stopsById.clear();
  for (const row of data.stops) {
    const props = decodeMapRow(row);
    state.stopsById.set(props.id, props);
  }
  renderStops().then(doneLoading);
}

// Kaders groter dan dit (graden) ververst de server niet apart (MAX_BBOX_DEGREES), dan toch alles.
const MAX_REFRESH_DEGREES = 0.45;
// Minimale marge (meter) rond het kaartbeeld bij die gedeeltelijke verversing.
const REFRESH_MARGIN_M = 1000;
// Na een curatoractie volgt na deze stilte nog een volledige herlading, voor wat buiten beeld veranderde.
const FULL_REFRESH_DELAY_MS = 15000;
let fullRefreshTimer = null;

/**
 * Na een curatoractie: enkel de rijen in het huidige kaartbeeld opnieuw ophalen (/api/stops/bbox, ~0,1 s)
 * i.p.v. de volledige set (~3,5 s opbouw + 3 MB, gemeten 2026-11-11). De curator werkt aan wat hij ziet, en
 * de server bouwt de volledige set intussen op de achtergrond opnieuw op; die halen we na
 * FULL_REFRESH_DELAY_MS stil op, voor wat de actie buiten beeld raakte (bv. een oude parent verderop).
 */
async function refreshAfterEdit() {
  // selectStop pant net vóór deze aanroep vaak nog naar de halte: het kader van het eindbeeld nemen.
  if (state.map.isMoving()) await new Promise((resolve) => state.map.once("moveend", resolve));
  const view = state.map.getBounds();
  // Marge rond het beeld: 10 % of minstens REFRESH_MARGIN_M, zodat wat net buiten beeld ligt ook mee ververst.
  const marginLat = REFRESH_MARGIN_M / 111320;
  const marginLon = marginLat / Math.cos((view.getCenter().lat * Math.PI) / 180);
  const padLon = Math.max((view.getEast() - view.getWest()) * 0.1, marginLon);
  const padLat = Math.max((view.getNorth() - view.getSouth()) * 0.1, marginLat);
  const box = {
    minLon: view.getWest() - padLon, minLat: view.getSouth() - padLat,
    maxLon: view.getEast() + padLon, maxLat: view.getNorth() + padLat,
  };
  if (box.maxLon - box.minLon > MAX_REFRESH_DEGREES || box.maxLat - box.minLat > MAX_REFRESH_DEGREES) {
    await loadStops();
    return;
  }
  const mine = ++loadStopsGeneration;
  const doneLoading = showMapLoading(mine, false);
  let data;
  try {
    data = await apiFetch("/api/stops/bbox?" + new URLSearchParams(box));
  } catch (e) {
    doneLoading();
    throw e;
  }
  if (mine !== loadStopsGeneration) return;
  const fresh = data.stops.map(decodeMapRow);
  const freshIds = new Set(fresh.map((p) => p.id));
  const inBox = (p) => p.lon >= box.minLon && p.lon <= box.maxLon && p.lat >= box.minLat && p.lat <= box.maxLat;
  // Zelfde regel als de server: een StopPlace hoort bij het kader als zijn punt erin ligt, een quay van een
  // vlak volgt zijn vlak (root). Wat de server terugstuurt, vervangt sowieso de oude rij met dat id.
  const removed = new Set();
  for (const p of state.stopsById.values()) {
    if (freshIds.has(p.id) || (!p.isQuay && inBox(p))) removed.add(p.id);
  }
  for (const p of state.stopsById.values()) {
    if (p.isQuay && removed.has(p.root)) removed.add(p.id);
  }
  // Enkel de gewijzigde features naar de kaart (updateData) i.p.v. alle ~93K opnieuw (setData): tekenen
  // ~0,2 i.p.v. ~0,4 s (gemeten 2026-11-11). Verwijderen gaat vóór toevoegen, dus een vervangen id mag in beide.
  const diff = { stops: { remove: [], add: [] }, areas: { remove: [], add: [] } };
  for (const id of removed) {
    diff[state.stopsById.get(id).ring ? "areas" : "stops"].remove.push(id);
    state.stopsById.delete(id);
  }
  for (const p of fresh) {
    state.stopsById.set(p.id, p);
    diff[p.ring ? "areas" : "stops"].add.push(mapFeature(p));
  }
  clearMovedMarker();
  const changed = (d) => d.remove.length || d.add.length;
  if (changed(diff.areas)) state.map.getSource("areas").updateData(diff.areas);
  if (!changed(diff.stops)) {
    doneLoading(); // geen stippen gewijzigd: er komen geen tegel-events, niet op idle wachten
  } else {
    state.map.getSource("stops").updateData(diff.stops);
    whenStopsDrawn().then(doneLoading);
  }
  clearTimeout(fullRefreshTimer);
  fullRefreshTimer = setTimeout(() => loadStops({ quiet: true }).catch(() => { /* volgende keer beter */ }), FULL_REFRESH_DELAY_MS);
}

// Laadmelding aan (tenzij stil); geeft de functie terug die hem weer verbergt, als er intussen niets nieuwers liep.
function showMapLoading(generation, quiet) {
  const loading = document.getElementById("map-loading");
  if (!quiet) loading.hidden = false;
  return () => {
    if (generation === loadStopsGeneration) loading.hidden = true;
  };
}

// Eén rij als feature voor de bron "areas" (met ring) of "stops". Het id staat ook bovenaan de feature:
// updateData (refreshAfterEdit) vindt features op dat id. StopPlace- en quay-id's zijn disjunct.
function mapFeature(props) {
  if (props.ring) {
    const area = { id: props.id, f: props.flags };
    if (inSplitTodo(props)) area.split = 1;
    return { type: "Feature", id: props.id, geometry: { type: "Polygon", coordinates: [props.ring] }, properties: area };
  }
  const p = { id: props.id, f: props.flags, k: props.disabledAt ? "d" : props.isSynthetic ? "g" : "s" };
  if (inSplitTodo(props)) p.split = 1;
  if (props.flags & FLAG_STATION && STATION_ICONS[props.transportMode]) p.icon = "station-" + props.transportMode;
  else if (MODE_ICONS[props.transportMode]) p.icon = "mode-" + props.transportMode;
  return { type: "Feature", id: props.id, geometry: { type: "Point", coordinates: [props.lon, props.lat] }, properties: p };
}

// state.stopsById -> de twee kaartbronnen. Belooft "getekend", zie whenStopsDrawn.
function renderStops() {
  clearMovedMarker();
  const points = [];
  const areas = [];
  for (const props of state.stopsById.values()) (props.ring ? areas : points).push(mapFeature(props));
  applyMapFilter();
  state.map.getSource("areas").setData({ type: "FeatureCollection", features: areas });
  state.map.getSource("stops").setData({ type: "FeatureCollection", features: points });
  return whenStopsDrawn();
}

// Klaar zodra de stippen hun tegels opnieuw hebben (~0,4 s na setData), niet pas bij "idle": dat wacht ook
// op OSM-tegels en fades (~2 s extra, gemeten 2026-11-11). Niet op de vlakken: onder hun minzoom laden die
// geen tegels (dan kwam pas idle), en erboven zijn ze even snel klaar. Idle blijft het vangnet.
function whenStopsDrawn() {
  return new Promise((resolve) => {
    const pending = new Set(["stops"]);
    const finish = () => {
      state.map.off("sourcedata", onData);
      state.map.off("idle", finish);
      resolve();
    };
    const onData = (e) => {
      // metadata/content: de bron zelf meldt nieuwe data; pas een tegel-event met isSourceLoaded is "getekend".
      if (pending.has(e.sourceId) && !e.sourceDataType && e.isSourceLoaded) pending.delete(e.sourceId);
      if (pending.size === 0) finish();
    };
    state.map.on("sourcedata", onData);
    state.map.once("idle", finish);
  });
}

// Kaartlaag (menu "Kaart"), "toon uitgeschakelde" en "verberg zonder modus" als filter op de lagen. Voor een quay van een vlak zet de server de vlaggen
// van dat vlak mee, dus een nagekeken groep verdwijnt met haar quays.
function applyMapFilter() {
  if (!state.map.getLayer("stop-dot")) return; // stijl nog niet geladen: loadStops past de filter toe
  const conditions = [];
  if (!state.showDisabled) conditions.push(["==", ["%", ["get", "f"], FLAG_DISABLED * 2], 0]);
  if (state.hideModeless) conditions.push(["<", ["%", ["get", "f"], FLAG_MODELESS * 2], FLAG_MODELESS]);
  const review = state.mapLayer === "review" && state.me.curator;
  const split = state.mapLayer === "split" && state.me.curator && state.splitTodo;
  if (review) conditions.push(["<", ["%", ["get", "f"], FLAG_REVIEWED * 2], FLAG_REVIEWED]);
  if (split) conditions.push(["has", "split"]); // zie inSplitTodo
  state.map.setPaintProperty("stop-dot", "circle-radius", review ? TODO_DOT_RADIUS : DOT_RADIUS);
  state.map.setPaintProperty("stop-dot", "circle-stroke-width", review ? 1.5 : DOT_STROKE);
  if (state.movingId != null) conditions.push(["!=", ["get", "id"], state.movingId]);
  const filter = ["all", ...conditions];
  for (const layer of ["area-fill", "area-line", "stop-dot"]) state.map.setFilter(layer, filter);
  state.map.setFilter("stop-icon", ["all", ["has", "icon"], ...conditions]);
}

function onMarkerClick(id) {
  if (state.pickCallback) {
    const callback = state.pickCallback;
    state.pickCallback = null;
    callback(id);
    return;
  }
  if (state.group.active) {
    handleGroupPick(id);
    return;
  }
  if (state.merge.active) {
    handleMergePick(id);
    return;
  }
  selectStop(id);
}

// Geeft terug of de halte op de kaart staat om naartoe te gaan. Niet elke halte staat erop (bv. een
// kind van een parent met coördinaten, of een uitgeschakelde zonder toggle), zie de fallback in selectStop.
function panTo(id) {
  const props = state.stopsById.get(id);
  if (!props) return false;
  if (props.ring) {
    state.map.fitBounds(ringBounds(props.ring), { maxZoom: mapZoom(MAX_ZOOM - 1), padding: 60 });
  } else {
    state.map.easeTo({ center: [props.lon, props.lat], zoom: Math.max(state.map.getZoom(), mapZoom(DETAIL_ZOOM)) });
  }
  return true;
}

// "Locatie verplaatsen": één versleepbare DOM-marker bovenop de stip, weg bij de volgende loadStops.
// Verplaatsmodus: de stip van de halte zelf is verborgen (applyMapFilter), kaartklikken en tooltips staan uit
// (onMapClick, wireMapHover): anders opende een klik op de marker het keuzelijstje van de haltes eronder.
function clearMovedMarker() {
  if (!state.movedMarker) return;
  state.movedMarker.remove();
  state.movedMarker = null;
  state.movingId = null;
  applyMapFilter();
  const onEnd = state.moveEnded;
  state.moveEnded = null;
  if (onEnd) onEnd();
}

function startMoveMarker(props, onStarted, onEnded) {
  clearMovedMarker();
  const element = stopMarkerElement(props);
  element.classList.add("stop-marker-moving");
  const marker = new maplibregl.Marker({ element, draggable: true })
    .setLngLat([props.lon, props.lat]).addTo(state.map);
  marker.on("dragend", async () => {
    const { lat, lng } = marker.getLngLat();
    try {
      await apiFetch("/api/stops/" + props.id + "/location", { method: "POST", body: JSON.stringify({ lat, lon: lng }) });
      if (state.lastDetail && state.lastDetail.id === props.id) await selectStop(props.id);
    } catch (e) {
      showError(e);
    }
    await refreshAfterEdit(); // bij een fout staat de stip nog op de oude plek, bij succes op de nieuwe
  });
  state.movedMarker = marker;
  state.movingId = props.id;
  state.moveEnded = onEnded;
  applyMapFilter();
  state.map.easeTo({ center: [props.lon, props.lat], zoom: Math.max(state.map.getZoom(), mapZoom(DETAIL_ZOOM)) });
  onStarted();
}

document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && state.movedMarker) clearMovedMarker();
});

// --- Externe ids ------------------------------------------------------------

/** De ids waaronder afnemers deze halte kennen: eerst die uit de export (BE:SPR), dan identifier_resolved. */
function renderExternalIds(detail) {
  const ids = [...(detail.netexIds || []), ...(detail.identifiers || []).map((i) => `${i.scheme}:${i.value}`)];
  if (!ids.length) return "";
  return `<div class="external-ids">${ids.map((id) => `<span class="external-id"><code>${escapeHtml(id)}</code><button type="button"
    class="copy-id" data-id="${escapeHtml(id)}" title="${escapeHtml(t("panel.copyId"))}" aria-label="${escapeHtml(t("panel.copyId"))}">⧉</button></span>`).join("")}</div>`;
}

function wireCopyIds() {
  document.addEventListener("click", async (event) => {
    const btn = event.target.closest(".copy-id");
    if (!btn) return;
    await navigator.clipboard.writeText(btn.dataset.id);
    btn.textContent = "✓";
    setTimeout(() => { btn.textContent = "⧉"; }, 1200);
  });
}

// --- Zoeken ---------------------------------------------------------------

function wireSearch() {
  const input = document.getElementById("search");
  const results = document.getElementById("search-results");
  let debounceHandle = null;
  let generation = 0;

  input.addEventListener("input", () => {
    clearTimeout(debounceHandle);
    const mine = ++generation; // ook bij leeg veld: een lopende zoekopdracht mag de lijst niet meer vullen
    const query = input.value.trim();
    if (!query) {
      results.innerHTML = "";
      return;
    }
    debounceHandle = setTimeout(async () => {
      const matches = await apiFetch("/api/search?q=" + encodeURIComponent(query));
      if (mine !== generation) return;
      results.innerHTML = "";
      for (const match of matches) {
        const li = document.createElement("li");
        li.innerHTML = escapeHtml(match.path)
          + (match.matchedId ? ` <span class="search-result-id">${escapeHtml(match.matchedId)}</span>` : "")
          + (match.sourceCodes ? ` <span class="search-result-code">${escapeHtml(match.sourceCodes)}</span>` : "");
        li.addEventListener("click", () => {
          results.innerHTML = "";
          input.value = "";
          if (state.pickCallback) {
            const callback = state.pickCallback;
            state.pickCallback = null;
            callback(match.id, match.path);
          } else if (state.group.active) {
            handleGroupPick(match.id);
          } else if (state.merge.active) {
            handleMergePick(match.id);
          } else {
            selectStop(match.id);
          }
        });
        results.appendChild(li);
      }
    }, 250);
  });

  document.addEventListener("click", (event) => {
    if (!document.getElementById("search-box").contains(event.target)) {
      results.innerHTML = "";
    }
  });
}

// --- Detailpaneel -----------------------------------------------------------

function closePanel() {
  document.getElementById("panel").hidden = true;
  state.cameraMarker?.remove();
  state.cameraMarker = null;
  state.selectedStopId = null;
}

async function selectStop(id) {
  state.selectedStopId = id;
  refreshSplitTodo(id); // op de achtergrond; elke bewerking opent de halte opnieuw, dus ook daarna
  const wasVisible = panTo(id);
  // History parallel met detail starten (twee tunnel-round-trips die niet van elkaar afhangen).
  const historyPromise = state.me.authenticated
    ? apiFetch("/api/stops/" + id + "/history").catch(() => null)
    : Promise.resolve(null);
  // Plaats apart (ndov V220): een leesfout komt als readError in het blok, een HTTP-fout ook, nooit stil "geen plaats".
  const localityPromise = apiFetch("/api/stops/" + id + "/locality").catch((e) => ({ readError: e.message }));
  const nlChbPromise = apiFetch("/api/stops/" + id + "/nl-chb").catch((e) => ({ readError: e.message }));
  const linesPromise = apiFetch("/api/stops/" + id + "/lines").catch((e) => ({ readError: e.message }));
  const detail = await apiFetch("/api/stops/" + id);
  detail.localityInfo = await localityPromise;
  detail.nlChb = await nlChbPromise;
  detail.lines = await linesPromise;
  if (!wasVisible && detail.lat != null && detail.lon != null) {
    // Niet op de kaart (zie panTo) — pan rechtstreeks op de net opgehaalde coördinaten.
    state.map.easeTo({ center: [detail.lon, detail.lat], zoom: Math.max(state.map.getZoom(), mapZoom(DETAIL_ZOOM)) });
  }
  const history = await historyPromise;
  // Bewaard zodat een taalwissel het paneel kan herrenderen zonder opnieuw te bevragen — zie
  // refreshDynamicUiForLangChange().
  state.lastDetail = detail;
  state.lastHistory = history;
  renderPanel(detail, history);
  document.getElementById("panel").hidden = false;
}

function escapeHtml(value) {
  const div = document.createElement("div");
  div.textContent = value == null ? "" : String(value);
  // innerHTML laat aanhalingstekens staan, en de uitvoer komt ook in attributen terecht.
  return div.innerHTML.replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}

// chb.mode_dominance_rank (ndov V98); Business Rules CHB §7: het type van een general volgt de dominante modus.
const MODE_DOMINANCE = ["rail", "metro", "tram", "trolleyBus", "bus", "coach", "water", "cableway", "funicular", "air"];
// chb.mode_to_poorest_stop_type; geen type voor coach/water/... (daar oordeelt de database ook niet).
const MODE_TO_STOP_TYPE = { rail: "railStation", metro: "metroStation", tram: "onstreetTram", trolleyBus: "onstreetBus", bus: "onstreetBus" };

function dominantMode(modes) {
  const rank = (m) => (MODE_DOMINANCE.includes(m) ? MODE_DOMINANCE.indexOf(m) : 99);
  return [...new Set(modes.filter(Boolean))].sort((a, b) => rank(a) - rank(b))[0] || null;
}

// Zelfde voorwaarde als chb.stop_place_mode_mismatch (ndov V154): monomodaal zonder modus, een live quay wel.
function monomodalModeGap(d) {
  return d.kind === "monomodal" && !d.disabledAt && !d.transportMode
    && d.children.some((c) => c.isQuay && !c.disabledAt && c.transportMode);
}

function modesText(d) {
  if (!d.transportMode) return "-";
  return d.otherTransportModes?.length ? `${d.transportMode} (+ ${d.otherTransportModes.join(", ")})` : d.transportMode;
}

const MODE_ICONS = {
  bus: '<rect x="5" y="4" width="14" height="14" rx="2"/><path d="M5 11h14M8 18v2M16 18v2"/><circle cx="8.5" cy="14.5" r=".5"/><circle cx="15.5" cy="14.5" r=".5"/>',
  tram: '<rect x="6" y="7" width="12" height="11" rx="2"/><path d="M6 12h12M8 21l2-3M16 21l-2-3M9 3h6M12 3v4"/>',
  metro: '<circle cx="12" cy="12" r="9"/><path d="M8 16V8l4 5 4-5v8"/>',
  rail: '<path d="M8 3v18M16 3v18M5 7h14M5 12h14M5 17h14"/>',
};

// Bus- en tramstation: kleiner voertuig onder een dakje, zie FLAG_STATION.
const STATION_ICONS = {
  bus: '<path d="M3 8l9-5 9 5"/><rect x="7" y="10" width="10" height="9" rx="1.5"/><path d="M7 15h10M9 19v2M15 19v2"/>',
  tram: '<path d="M3 8l9-5 9 5"/><rect x="7" y="10" width="10" height="8" rx="1.5"/><path d="M7 14h10M9 21l1-3M15 21l-1-3"/>',
};

function modeIcon(mode, size, strokeWidth) {
  return svgIcon(MODE_ICONS[mode], size, strokeWidth);
}

function svgIcon(icon, size, strokeWidth) {
  return icon ? `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${strokeWidth}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${icon}</svg>` : "";
}

function modeBadge(mode) {
  return `<span class="badge badge-mode${MODE_ICONS[mode] ? " badge-mode-" + mode : ""}">${modeIcon(mode, 14, 2)}${escapeHtml(mode)}</span>`;
}

function modeBadges(d) {
  if (!d.transportMode) return `<span class="badge badge-mode-none">${escapeHtml(t("group.noMode"))}</span>`;
  return [d.transportMode, ...(d.otherTransportModes || [])].map(modeBadge).join(" ");
}

function autoGroupBadge() {
  return `<span class="badge badge-auto" title="${escapeHtml(t("panel.autoGroupHint"))}">${escapeHtml(t("panel.autoGroupBadge"))}</span>`;
}

function kindBadge(kind) {
  return kind ? ` <span class="badge badge-synthetic">${escapeHtml(t("kind." + kind))}</span>` : "";
}

function renderPanel(detail, history) {
  const content = document.getElementById("panel-content");
  const parentLine = detail.path ? escapeHtml(detail.path) : t("panel.noPath");
  const sourcesLine = detail.sources.length
    ? detail.sources.map((s) => escapeHtml(`${s.sourceSchema}:${s.sourceId} (${s.sourceName})`)).join(", ")
    : t("panel.syntheticNoSource");
  // chb#29: een treinstation hoort precies één UIC te hebben (ndov V185).
  const uics = [...new Set(detail.sources.map((s) => s.uic).filter(Boolean))].sort();

  const duplicates = duplicateQuaysAmong(detail.children);
  const childrenSection = detail.children.length ? `
    <section>
      <h3>${escapeHtml(t("panel.childrenHeading", { count: detail.children.length }))}</h3>
      <p class="hint-text">${escapeHtml(t("panel.childrenHint"))}</p>
      <table><tbody>
        ${detail.children.map((c) => `
          <tr class="child-row${c.disabledAt ? " child-row-disabled" : ""}" data-id="${c.id}" style="cursor:pointer"${c.disabledAt ? ` title="${escapeHtml(t("panel.disabledSince", { date: formatTimestamp(c.disabledAt) }))}"` : ""}>
            <td>${escapeHtml(c.displayName)}${c.isQuay ? ` <span class="badge badge-physical">${escapeHtml(t("panel.quayBadge"))}</span>` : kindBadge(c.kind)}${c.disabledAt ? ` <span class="badge badge-disabled">${escapeHtml(t("panel.disabledBadge"))}</span>` : ""}${duplicateBadge(c, duplicates.get(c.id))}</td>
            <td>${escapeHtml(c.publicCode || "")}</td>
            <td class="hint-text">${escapeHtml(modesText(c))}</td>
            <td class="hint-text" title="${escapeHtml(t("panel.feeds"))}">${escapeHtml(c.sourceSchemas.join(", "))}</td>
          </tr>`).join("")}
      </tbody></table>
    </section>` : "";

  const reviewSection = state.me.curator ? `
    <section>
      <h3>${escapeHtml(t("panel.reviewHeading"))}</h3>
      ${detail.reviewedAt
        ? `<p>${escapeHtml(t("panel.reviewedOn", { date: formatTimestamp(detail.reviewedAt) }))}</p>
           <button class="secondary" id="unreview-btn">${escapeHtml(t("panel.reopen"))}</button>`
        : `<p class="hint-text">${escapeHtml(t("panel.notReviewedYet"))}</p>
           <button id="review-btn">${escapeHtml(t("panel.markReviewed"))}</button>`}
    </section>` : "";

  const canDelete = detail.isSynthetic && !detail.isWrapper && detail.children.length === 0 && detail.sources.length === 0;
  const deleteSection = !state.me.curator ? "" : detail.deletedAt ? `
    <section>
      <h3>${escapeHtml(t("panel.deletedHeading"))}</h3>
      <p>${escapeHtml(t("panel.deletedText", { date: formatTimestamp(detail.deletedAt) }))}</p>
      <button class="secondary" id="restore-btn">${escapeHtml(t("panel.restore"))}</button>
    </section>` : canDelete ? `
    <section>
      <h3>${escapeHtml(t("panel.manageHeading"))}</h3>
      <button class="danger" id="delete-btn">${escapeHtml(t("panel.deleteNode"))}</button>
    </section>` : "";

  // Ook een quay (stip binnen het vlak van zijn groep) is versleepbaar; chb.set_location/reset_location kennen het quay-niveau.
  const moveSection = state.me.curator ? `
    <section>
      <h3>${escapeHtml(t("panel.locationHeading"))}</h3>
      <p class="hint-text">${escapeHtml(t("panel.moveHint"))}</p>
      <button class="secondary" id="move-location-btn">${escapeHtml(t("panel.moveLocation"))}</button>
      ${detail.isWrapper || detail.isQuay ? `<button class="secondary" id="reset-location-btn">${escapeHtml(t("panel.resetLocation"))}</button>` : ""}
    </section>` : "";

  const recomputeSection = state.me.curator && detail.isSynthetic && !detail.isWrapper && detail.children.length ? `
    <section>
      <h3>${escapeHtml(t("panel.locationHeading"))}</h3>
      <p class="hint-text">${escapeHtml(t("panel.recomputeHint"))}</p>
      <button class="secondary" id="recompute-location-btn">${escapeHtml(t("panel.recomputeLocation"))}</button>
    </section>` : "";

  const wrapperSection = state.me.curator && detail.isWrapper ? `
    <section>
      <h3>${escapeHtml(t("panel.wrapperHeading"))} ${helpLink("general")}</h3>
      <p class="hint-text">${escapeHtml(t("panel.wrapperHint"))}</p>
      <button class="secondary" id="promote-btn">${escapeHtml(t("panel.promote"))}</button>
    </section>` : "";

  const typeBadge = `<span class="badge ${detail.isSynthetic ? "badge-synthetic" : "badge-physical"}">${escapeHtml(stopTypeLabel(detail.stopType))}</span>`;
  const autoBadge = detail.sourceStation ? autoGroupBadge() : "";
  const reviewBadge = detail.reviewedAt ? `<span class="badge badge-reviewed">${escapeHtml(t("panel.reviewedBadge"))}</span>` : "";
  const disabledBadge = detail.disabledAt
    ? `<span class="badge badge-disabled" title="${escapeHtml(t("panel.disabledSince", { date: formatTimestamp(detail.disabledAt) }))}">${escapeHtml(t("panel.disabledBadge"))}</span>`
    : "";

  let html = `
    <h2>${escapeHtml(detail.displayName)}</h2>
    <div class="path">${parentLine}</div>
    ${renderExternalIds(detail)}
    <div class="badge-row">${typeBadge}${kindBadge(detail.kind)}${autoBadge}${reviewBadge}${disabledBadge}</div>
    ${detail.kind === "general" && !detail.transportMode ? `<p class="error-text">${escapeHtml(t("panel.generalNoMode"))}</p>` : ""}
    ${monomodalModeGap(detail) ? `<p class="error-text">${escapeHtml(t("panel.monomodalNoMode"))} <a href="#" id="mode-mismatch-link">${escapeHtml(t("toolbar.modeMismatches"))}</a></p>` : ""}
    ${detail.kind === "general" && detail.transportMode && !detail.otherTransportModes?.length ? `<p class="error-text">${escapeHtml(t("panel.generalSingleMode"))} ${helpLink("general")}</p>` : ""}
    ${renderLocalitySection(detail)}
    ${renderNlChbSection(detail)}
    ${detail.isQuay ? collapsibleSection("epiap", t("epiapPanel.heading"), `<div id="epiap-panel"><p class="hint-text">${escapeHtml(t("common.loading"))}</p></div>`) : ""}
    ${renderLinesSection(detail)}
    ${renderExportHiddenSection(detail)}
    <dl>
      ${detail.attributes._resolved_address ? `<dt>${escapeHtml(t("panel.address"))}</dt><dd>${escapeHtml(detail.attributes._resolved_address)}</dd>` : ""}
      <dt>${escapeHtml(t("panel.transportMode"))}</dt><dd>${escapeHtml(modesText(detail))}</dd>
      <dt>${escapeHtml(t("panel.publicCode"))}</dt><dd>${escapeHtml(detail.publicCode || "-")}</dd>
      <dt>${escapeHtml(t("panel.origin"))}</dt><dd>${sourcesLine}</dd>
      ${uics.length ? `<dt>${escapeHtml(t("panel.uic"))}</dt><dd${uics.length > 1 ? ' class="error-text"' : ""}>${escapeHtml(uics.join(", "))}</dd>` : ""}
      ${detail.sourceStation ? `<dt>${escapeHtml(t("panel.sourceStation"))}</dt><dd>${escapeHtml(detail.sourceStation)}</dd>` : ""}
      ${detail.firstSeenAt ? `<dt>${escapeHtml(t("panel.firstSeen"))}</dt><dd>${escapeHtml(formatTimestamp(detail.firstSeenAt))}</dd>` : ""}
      ${detail.lastSeenAt ? `<dt>${escapeHtml(t("panel.lastSeen"))}</dt><dd>${escapeHtml(formatTimestamp(detail.lastSeenAt))}</dd>` : ""}
      <dt>${escapeHtml(t("panel.synthetic"))}</dt><dd>${detail.isSynthetic ? escapeHtml(t("common.yes")) : escapeHtml(t("common.no"))}</dd>
    </dl>
    ${renderNamesSection(detail)}
    ${renderAliasesSection(detail)}
    ${renderStreetViewSection(detail)}
    ${renderIdentifiersSection(detail)}
    ${reviewSection}
    ${wrapperSection}
    ${moveSection}
    ${recomputeSection}
    ${childrenSection}
    ${collapsibleSection("attributes", t("panel.attributesHeading"), `
      <table id="attr-table"><tbody>
        ${Object.entries(detail.attributes).filter(([k]) => !/^name_[a-z]{2,3}$/.test(k)).map(([k, v]) => attributeRow(detail.id, k, v)).join("")}
      </tbody></table>
      ${state.me.curator ? `
      <h4>${escapeHtml(t("panel.attrAddHeading"))}</h4>
      <form class="inline-form" id="attr-form">
        <label>${escapeHtml(t("common.key"))}
          <input name="key" required>
        </label>
        <label>${escapeHtml(t("common.value"))}
          <input name="value" required>
        </label>
        <button type="submit">${escapeHtml(t("common.save"))}</button>
        <span class="error-text" id="attr-error"></span>
      </form>` : ""}`)}
    ${deleteSection}
  `;

  if (state.me.curator) {
    html += renderEditSections(detail);
  }
  if (state.me.authenticated) {
    html += renderHistorySection(history);
  }

  content.innerHTML = html;
  wirePanelActions(detail);
  content.querySelectorAll(".nl-chb-quay").forEach((a) => a.addEventListener("click", (event) => {
    event.preventDefault();
    selectStop(Number(a.dataset.id));
  }));
  wireExportHidden(detail);
  wireEpiapPanel(detail);
  showCameraSuggestion(detail);
}

// EPIAP per quay (ndov V224-V230): alle keys die de export schrijft, per bron; een curator zet een curated waarde
// (wint van elke bron, behalve een limitation op NL-grond: daar beslist het NL CHB, V246). Geladen bij openklappen.
const epiapPanelState = { all: false };
function wireEpiapPanel(detail) {
  const details = document.querySelector('#panel-content details[data-section="epiap"]');
  if (!details) return;
  let loaded = false;
  const maybeLoad = () => { if (details.open && !loaded) { loaded = true; loadEpiapPanel(document.getElementById("epiap-panel"), detail); } };
  details.addEventListener("toggle", maybeLoad);
  maybeLoad();
}

function renderEpiapPanel(box, detail, data) {
  const today = new Date().toISOString().slice(0, 10);
  const fmt = (v) => (v ?? "").replaceAll(",", ", ");
  const input = (k, current) => {
    const options = (vals) => vals.map((v) => `<option${v === current ? " selected" : ""}>${escapeHtml(v)}</option>`).join("");
    switch (k.datatype) {
      case "limitation": return `<select name="value">${options(["true", "false", "unknown", ...(k.netexClass === "Quay" ? [] : ["partial"])])}</select>`;
      case "boolean": return `<select name="value">${options(["true", "false"])}</select>`;
      case "enum": return `<select name="value">${options(k.enumValues)}</select>`;
      case "enum_list": {
        const chosen = new Set((current ?? "").split(","));
        return `<select name="value" multiple size="${Math.min(6, k.enumValues.length)}">${k.enumValues.map((v) =>
          `<option${chosen.has(v) ? " selected" : ""}>${escapeHtml(v)}</option>`).join("")}</select>`;
      }
      case "integer": return `<input name="value" type="number" step="1" required value="${escapeHtml(current ?? "")}">`;
      case "length_m": return `<input name="value" type="number" step="0.01" min="0" required value="${escapeHtml(current ?? "")}" title="m">`;
      case "decimal": return `<input name="value" type="number" step="any" required value="${escapeHtml(current ?? "")}">`;
      default: return `<input name="value" required value="${escapeHtml(current ?? "")}">`;
    }
  };
  const sections = data.elements.map((element) => {
    const keys = data.keys.filter((k) => k.netexClass === element.netexClass);
    const rows = keys.map((k) => {
      const values = data.values.filter((v) => v.elementId === element.id && v.key === k.key);
      const pub = element.netexClass === "Quay" && k.datatype === "limitation"
        ? (data.published[k.key] ? { value: data.published[k.key].split("|")[0], source: data.published[k.key].split("|")[1] } : { value: "unknown", source: "-" })
        : values[0];
      if (!epiapPanelState.all && !values.length && !k.minimal) return "";
      const curated = values.find((v) => v.source === "curated");
      const sources = values.map((v) => `${v.source}: ${fmt(v.value)}${v.observedAt ? ` (${v.observedAt})` : ""}`).join(" · ");
      return `<tr>
        <td${k.minimal ? ' class="epiap-minimal"' : ""}>${escapeHtml(k.key)}</td>
        <td>${pub ? `<strong>${escapeHtml(fmt(pub.value))}</strong> <span class="hint-text">(${escapeHtml(pub.source)})</span>` : '<span class="hint-text">-</span>'}</td>
        <td class="hint-text">${escapeHtml(sources)}${curated ? `<br>${escapeHtml([curated.note, t("place.curatedBy", { by: curated.updatedBy, date: curated.observedAt })].join(" · "))}` : ""}</td>
        <td>${state.me.curator ? `<button type="button" class="secondary epiap-edit">${escapeHtml(t("epiapPanel.edit"))}</button>` : ""}</td>
      </tr>
      ${state.me.curator ? `<tr class="epiap-form-row" hidden><td colspan="4">
        <form class="prefix-form" data-element="${element.id}" data-key="${escapeHtml(k.key)}">
          ${input(k, curated?.value ?? pub?.value)}
          <input type="date" name="observedAt" required max="${today}" value="${today}" title="${escapeHtml(t("epiap.observedAt"))}">
          <input name="note" required placeholder="${escapeHtml(t("epiap.note"))}">
          <button type="submit">${escapeHtml(t("epiap.set"))}</button>
          ${curated ? `<button type="button" class="secondary epiap-undo">${escapeHtml(t("epiap.removeCurated"))}</button>` : ""}
          <span class="error-text"></span>
        </form></td></tr>` : ""}`;
    }).join("");
    const heading = element.netexClass === "Quay" ? "" : `<h4>${escapeHtml(element.netexClass)} ${element.id}</h4>`;
    return `${heading}<table class="epiap-table"><tbody>${rows || `<tr><td class="hint-text">${escapeHtml(t("epiap.none"))}</td></tr>`}</tbody></table>`;
  }).join("");
  box.innerHTML = `<p class="hint-text">${escapeHtml(t("epiapPanel.hint"))}</p>
    <label class="hint-text"><input type="checkbox" id="epiap-all"${epiapPanelState.all ? " checked" : ""}> ${escapeHtml(t("epiapPanel.allKeys"))}</label>
    ${sections}`;
  box.querySelector("#epiap-all").addEventListener("change", (event) => {
    epiapPanelState.all = event.target.checked;
    renderEpiapPanel(box, detail, data);
  });
  box.querySelectorAll(".epiap-edit").forEach((btn) => btn.addEventListener("click", () => {
    const formRow = btn.closest("tr").nextElementSibling;
    formRow.hidden = !formRow.hidden;
  }));
  box.querySelectorAll("form[data-key]").forEach((form) => {
    const url = `/api/elements/${form.dataset.element}/curated/${encodeURIComponent(form.dataset.key)}`;
    const errorEl = form.querySelector(".error-text");
    const send = async (options) => {
      errorEl.textContent = "";
      try {
        await apiFetch(url, options);
        loadEpiapPanel(box, detail);
      } catch (e) {
        showActionError(errorEl, e);
      }
    };
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      const v = form.elements.value;
      const value = v.multiple ? [...v.selectedOptions].map((o) => o.value).join(",") : v.value;
      send({ method: "PUT", body: JSON.stringify({ value, observedAt: form.elements.observedAt.value, note: form.elements.note.value }) });
    });
    form.querySelector(".epiap-undo")?.addEventListener("click", () => send({ method: "DELETE" }));
  });
}

async function loadEpiapPanel(box, detail) {
  try {
    const data = await apiFetch(`/api/stops/${detail.id}/epiap`);
    if (box.isConnected) renderEpiapPanel(box, detail, data);
  } catch (e) {
    box.innerHTML = `<p class="error-text">${escapeHtml(e.message)}</p>`;
  }
}

// Street View bij een quay. Attribuut streetview = "lat,lon,heading,pitch[,fov[,pano,jjjj-mm]]" (curator richt het panorama) of "none"
// (Street View onmogelijk; streetViewPov valt dan terug op de halte);
// zonder attribuut kiest Google het dichtste panorama bij de halte, kijkrichting noord.
// Sleutelloze, ongedocumenteerde svembed: geen Google-kosten. Richten gebeurt door een Maps-link te plakken.
function streetViewPov(detail) {
  const sv = detail.attributes?.streetview?.split(",").slice(0, 5).map(Number);
  if (!(sv?.length >= 4 && sv.every(Number.isFinite))) return [detail.lat, detail.lon, 0, 0, 90];
  // fov (graden, de "y" in een Maps-link) is later bijgekomen: oude waarden zonder fov krijgen Googles standaard 90.
  return [...sv.slice(0, 4), Math.min(100, Math.max(10, sv[4] ?? 90))];
}

// Ouder beeld (Tijdmachine in Google Maps, bv. de halte vóór werken): pano-id en opnamemaand achter de fov, of null.
function streetViewHistoric(detail) {
  const [pano, date] = detail.attributes?.streetview?.split(",").slice(5) ?? [];
  return pano ? { pano, date } : null;
}

// Zelfde drempels als StopViewerRepository.findLocationSuspects.
const CAMERA_FAR_M = 30;
const HEADING_OFF_DEG = 90;
const HEADING_MIN_M = 5;

// Afstand (m) en richting (graden vanaf noord) van punt a naar b, plat benaderd: genoeg voor tientallen meters.
function distanceAndBearing(aLat, aLon, bLat, bLon) {
  const dy = (bLat - aLat) * 111320;
  const dx = (bLon - aLon) * 111320 * Math.cos(aLat * Math.PI / 180);
  return [Math.hypot(dx, dy), (Math.atan2(dx, dy) * 180 / Math.PI + 360) % 360];
}

// Een bevestigde Street View waarvan de camera ver van de quay staat, of die van de quay wegkijkt: de locatie lijkt
// verdacht. Geeft [lat, lon, meters] van de camera, of null.
function cameraSuggestion(detail) {
  if (!detail.isQuay || detail.lat == null || !detail.attributes?.streetview) return null;
  const [lat, lon, heading] = streetViewPov(detail);
  const [m, bearing] = distanceAndBearing(lat, lon, detail.lat, detail.lon);
  const off = Math.abs(((bearing - heading + 540) % 360) - 180);
  return m > CAMERA_FAR_M || (m > HEADING_MIN_M && off > HEADING_OFF_DEG) ? [lat, lon, Math.round(m)] : null;
}

// Poppetje (Street View), in de stijl van de modus-iconen.
const PEGMAN_ICON = '<circle cx="12" cy="4.5" r="2.5"/><path d="M9 21v-6H7.5v-5a2 2 0 0 1 2-2h5a2 2 0 0 1 2 2v5H15v6z"/>';

function renderStreetViewSection(detail) {
  if (!detail.isQuay || detail.lat == null) return "";
  const suggestion = cameraSuggestion(detail);
  const historic = streetViewHistoric(detail);
  return `
    <section>
      ${suggestion ? `<p class="error-text">${escapeHtml(t("panel.cameraSuggestion", { m: suggestion[2] }))}</p>` : ""}
      <button class="secondary with-icon" id="streetview-btn">${svgIcon(PEGMAN_ICON, 16, 2)}${escapeHtml(t("panel.streetViewHeading"))}</button>
      ${historic ? `<p class="hint-text">${escapeHtml(t("panel.streetViewHistoric", { date: historic.date }))}</p>` : ""}
    </section>`;
}

// Suggestie, geen actie: een gestippelde stip op de camerapositie. Verplaatsen doet de curator zelf.
function showCameraSuggestion(detail) {
  state.cameraMarker?.remove();
  state.cameraMarker = null;
  const suggestion = cameraSuggestion(detail);
  if (!suggestion) return;
  const element = document.createElement("div");
  element.className = "camera-marker";
  element.title = t("panel.cameraMarker");
  state.cameraMarker = new maplibregl.Marker({ element }).setLngLat([suggestion[1], suggestion[0]]).addTo(state.map);
}

// Groot in het dialoogvenster van de rapporten; curator richt of plakt hier.
function openStreetViewDialog(detail) {
  const [lat, lon, heading, pitch, fov] = streetViewPov(detail);
  const historic = streetViewHistoric(detail);
  const pano = historic ? `&panoid=${historic.pano}` : "";
  // ponytail: cbp-zoom uit fov is een schatting (formaat ongedocumenteerd); bijstellen als het beeld te ver/dichtbij staat.
  const embed = `https://maps.google.com/maps?layer=c&cbll=${lat},${lon}&cbp=11,${heading},0,${Math.max(0, Math.log2(90 / fov)).toFixed(2)},${-pitch}${pano}&output=svembed`;
  const open = `https://www.google.com/maps/@?api=1&map_action=pano&viewpoint=${lat},${lon}&heading=${heading}&pitch=${pitch}&fov=${fov}`
    + (historic ? `&pano=${historic.pano}` : "");
  showDialog(`
    <h2>${escapeHtml(t("panel.streetViewHeading"))} · ${escapeHtml(detail.displayName)}</h2>
    <div id="streetview-box"><iframe class="streetview" src="${escapeHtml(embed)}" loading="lazy" title="${escapeHtml(t("panel.streetViewHeading"))}"></iframe></div>
    ${historic ? `<p class="hint-text">${escapeHtml(t("panel.streetViewHistoric", { date: historic.date }))}</p>` : ""}
    <div class="streetview-tools">
      <a href="${escapeHtml(open)}" target="_blank" rel="noopener">${escapeHtml(t("panel.streetViewOpen"))}</a>
      ${state.me.curator ? `
      ${detail.attributes?.streetview ? "" : `<button class="secondary" id="streetview-confirm">${escapeHtml(t("panel.streetViewConfirm"))}</button>`}
      ${detail.attributes?.streetview === "none" ? `<span class="hint-text">${escapeHtml(t("panel.streetViewNoneSet"))}</span>` : `<button class="secondary" id="streetview-none">${escapeHtml(t("panel.streetViewNone"))}</button>`}
      ${detail.attributes?.streetview ? `<button class="secondary" id="streetview-reset">${escapeHtml(t("panel.streetViewReset"))}</button>` : ""}` : ""}
    </div>
    ${state.me.curator ? `
    <form id="streetview-form">
      <p class="hint-text">${escapeHtml(t("panel.streetViewPasteHint"))}</p>
      <div class="streetview-paste">
        <input name="url" type="url" placeholder="https://www.google.com/maps/@50.84,4.35,3a,75y,90h,90t/...">
        <button type="submit" class="secondary">${escapeHtml(t("panel.streetViewPasteSave"))}</button>
      </div>
    </form>
    <p class="error-text" id="streetview-error"></p>` : ""}
    <div class="dialog-actions">
      <button type="button" class="secondary" id="streetview-close">${escapeHtml(t("common.close"))}</button>
    </div>
  `);
  document.getElementById("streetview-close").addEventListener("click", closeDialog);
  // Het standaardbeeld is goed: toch opslaan, zodat de quay als bevestigd telt (rapport: quays zonder streetview).
  document.getElementById("streetview-confirm")?.addEventListener("click", () => guarded(async () => {
    await apiFetch("/api/stops/" + detail.id + "/attributes/streetview", { method: "PUT", body: JSON.stringify({ value: streetViewPov(detail).join(",") }) });
    closeDialog();
    await selectStop(detail.id);
  }));
  // Geen bruikbaar beeld (afgesloten weg, nieuwe of tijdelijke halte): afgehandeld, tot de import de quay verplaatst (V217).
  document.getElementById("streetview-none")?.addEventListener("click", () => guarded(async () => {
    await apiFetch("/api/stops/" + detail.id + "/attributes/streetview", { method: "PUT", body: JSON.stringify({ value: "none" }) });
    closeDialog();
    await selectStop(detail.id);
  }));
  document.getElementById("streetview-form")?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const errorEl = document.getElementById("streetview-error");
    const value = parseStreetViewUrl(event.target.elements.url.value);
    if (!value) { errorEl.textContent = t("panel.streetViewBadUrl"); return; }
    try {
      await apiFetch("/api/stops/" + detail.id + "/attributes/streetview", { method: "PUT", body: JSON.stringify({ value }) });
      // Open laten met het nieuwe beeld, zodat de curator ziet of het klopt.
      await selectStop(detail.id);
      openStreetViewDialog(state.lastDetail);
    } catch (e) {
      showActionError(errorEl, e);
    }
  });
  document.getElementById("streetview-reset")?.addEventListener("click", () => guarded(async () => {
    await apiFetch("/api/stops/" + detail.id + "/attributes/streetview", { method: "DELETE" });
    closeDialog();
    await selectStop(detail.id);
  }));
}

// Richten: een Street View-link uit Google Maps plakken.
// "https://www.google.com/maps/@50.8466,4.3528,3a,75y,123.4h,85.2t/..." → "lat,lon,heading,pitch,fov"
// (t = tilt: 90 is de horizon; pitch = t - 90, positief = omhoog; y = fov). Geen @lat,lon → null.
// Ouder beeld via de Tijdmachine: data=...!1s<pano>!2e0...!5s20190601T000000 → ook ",pano,2019-06". Een link
// naar het actuele beeld (geen !5s) pint geen pano, zodat een nieuwer beeld van Google vanzelf verschijnt.
function parseStreetViewUrl(url) {
  const at = url.match(/@(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)([^/]*)/);
  if (!at) return null;
  const h = at[3].match(/,(-?[\d.]+)h\b/);
  const tilt = at[3].match(/,([\d.]+)t\b/);
  const fov = at[3].match(/,([\d.]+)y\b/);
  const pano = url.match(/!1s([A-Za-z0-9_-]+)!2e0/);
  const date = url.match(/!5s(\d{4})(\d{2})/);
  return [at[1], at[2], h ? +h[1] : 0, tilt ? Math.round((tilt[1] - 90) * 10) / 10 : 0, fov ? +fov[1] : 90,
    ...(pano && date ? [pano[1], `${date[1]}-${date[2]}`] : [])].join(",");
}

// Plaats (ndov V220, #227): alles uit geocoding.quay_locality_effective, de viewer leidt zelf niets af en vult niets in.
// Curator: locality_code (keuze uit de deelgemeenten en gehuchten in de buurt) en bare_name_<taal>; nooit de afgeleide _-sleutels.
// Een kale naam opslaan zet in één keer ook de gekozen plaats en name_<taal> (PUT /locality-name).
const LOCALITY_LANGS = ["nl", "fr", "de"];
const REASON_CLASS = { place_match: "loc-ok", municipality_match: "", neighbour_match: "loc-warn", name_is_place: "loc-muted", no_match: "loc-bad",
  prefix_match: "loc-ok", no_prefix: "loc-muted" };
const PENCIL_ICON = '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/>';
const RESET_ICON = '<path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/>';

// "[AFSNEE] (Gent)": tekst tussen haken is een deelgemeente zonder officiële naam, gedempt in plaats van als naam.
function localityHtml(label) {
  if (label == null) return "-";
  const missing = escapeHtml(t("locality.nameMissing"));
  return escapeHtml(label).replace(/\[([^\]]+)\]/g, (_, n) => `<em class="loc-missing" title="${missing}">${n}</em>`)
    + (label.includes("[") ? ` <span class="hint-text">(${missing})</span>` : "");
}

function saveIconButton() {
  return `<button type="submit" class="icon-button" title="${escapeHtml(t("common.save"))}" aria-label="${escapeHtml(t("common.save"))}">${svgIcon(SAVE_ICON, 16, 2)}</button>`;
}

// cls mag eigen attributen meedragen ('x" data-key="y'): alleen vaste tekst uit deze file, nooit invoer.
function resetIconButton(label, cls) {
  return `<button type="button" class="icon-button secondary ${cls}" title="${escapeHtml(label)}" aria-label="${escapeHtml(label)}">${svgIcon(RESET_ICON, 16, 2)}</button>`;
}

function curatedBadge(source) {
  return source === "curated" ? ` <span class="badge badge-curated">${escapeHtml(t("locality.curated"))}</span>` : "";
}

function renderLocalitySection(detail) {
  const info = detail.localityInfo;
  if (info?.readError) {
    return `<section class="locality"><p class="error-text">${escapeHtml(t("locality.readError", { error: info.readError }))}</p></section>`;
  }
  return detail.isQuay ? renderQuayLocality(detail, info) : renderStopPlaceLocality(detail, info);
}

// NL CHB-koppeling (ndov V225, chb.nl_chb_link): state en wat ze aanstuurt, alleen bij quays met een nl_chb_quay-koppeling
// of op Nederlands grondgebied. Zelfde kleuren op de kaart (overzicht, "Toon op kaart").
const NL_STATE_COLOR = { active: "#1f8a53", station: "#2b7bb9", lapsed: "#c82828", ambiguous: "#7a3fb8", missing: "#e8590c" };
const NL_STATE_CLASS = { active: "loc-ok", station: "loc-ok", lapsed: "loc-bad", ambiguous: "loc-bad", missing: "loc-warn" };

// Wat de export met de quay doet (ndov V237).
const NL_EXPORT_CLASS = { nl_quay: "loc-ok", nl_station: "loc-ok", cross_ref: "loc-ok", be_spr_fallback: "loc-warn", be_spr_alerted: "loc-ok", left_out: "", be_spr: "loc-warn" };
const NL_FAR_M = 50;
function nlExportBadge(row) {
  return `<span class="badge loc-reason ${NL_EXPORT_CLASS[row.export] ?? ""}" title="${escapeHtml(t("nlChb.exportHint." + row.export))}">${escapeHtml(t("nlChb.export." + row.export))}</span>`;
}
function nlChbFacts(r) {
  return [r.servedBy.length ? t("nlChb.servedBy") + " " + r.servedBy.join(", ") : null,
    r.nlJourneys ? t("nlChb.nlJourneys", { n: r.nlJourneys, spr: r.nlSprRefs }) : null,
    r.nlQuayId && !r.nlInEpiap ? t("nlChb.notInEpiap") : null,
    r.distanceM > NL_FAR_M ? t("nlChb.far") : null,
    r.uicCount > 1 ? t("nlChb.uics", { n: r.uicCount }) : null].filter(Boolean);
}

function nlChbBadge(row) {
  const uses = row.uses.length ? row.uses.map((u) => t("nlChb.uses." + u)).join(" + ") : t("nlChb.usesNone");
  return `<span class="badge loc-reason ${NL_STATE_CLASS[row.state] ?? ""}" title="${escapeHtml(t("nlChb.stateHint." + row.state))}">${escapeHtml(t("nlChb.badge", { state: t("nlChb.state." + row.state), uses }))}</span>`;
}

function renderNlChbSection(detail) {
  const rows = detail.nlChb;
  if (rows?.readError) return `<section class="nl-chb"><p class="error-text">${escapeHtml(t("nlChb.readError", { error: rows.readError }))}</p></section>`;
  if (!rows?.length) return "";
  if (!detail.isQuay) {
    return `<section class="nl-chb"><ul class="loc-list">${rows.map((r) => `
      <li><a href="#" class="nl-chb-quay" data-id="${r.quayId}">${escapeHtml(r.quayName)}</a> ${nlChbBadge(r)} ${nlExportBadge(r)}</li>`).join("")}</ul></section>`;
  }
  const r = rows[0];
  const row = (label, value) => value == null || value === "" ? "" : `<dt>${escapeHtml(label)}</dt><dd>${escapeHtml(value)}</dd>`;
  const link = r.state === "station" || r.stationSource === "curated"
    ? `<dl>${row(t("nlChb.station"), r.nlStationId ?? r.stationLink)}${row(t("nlChb.quay"), r.nlPlatformId)}
        ${row(t("nlChb.stationSource"), r.stationSource ? t("nlChb.stationSource." + r.stationSource) : null)}
        ${r.stationSource === "curated" ? row(t("nlChb.status"), r.stationLinkStatus) : ""}${row("UIC", r.uic)}</dl>`
    : r.state === "missing"
    ? `<p class="hint-text">${escapeHtml(t(r.transportMode === "rail" ? "nlChb.missingRailHint" : "nlChb.missingHint", { uic: r.uic ?? "–" }))}${r.served ? " " + escapeHtml(t("nlChb.served")) : ""}</p>`
    : `<dl>
        ${row(t("nlChb.quay"), r.nlQuayId ?? r.nlQuayCode)}
        ${row(t("nlChb.name"), r.nlName)}
        ${row(t("nlChb.status"), r.nlStatus)}
        ${row(t("nlChb.distance"), r.distanceM != null ? t("nlChb.meters", { m: r.distanceM }) : null)}
        ${row(t("nlChb.origin"), r.linkOrigin ? t("identifiers.origin." + r.linkOrigin) : null)}
        ${r.links > 1 ? row(t("nlChb.links"), String(r.links)) : ""}
      </dl>`;
  const values = r.values.length ? `
      <h4>${escapeHtml(t("nlChb.valuesHeading"))}</h4>
      <table><tbody>${r.values.map((v) => `
        <tr><td>${escapeHtml(v.key)}</td><td>${escapeHtml(v.value)}</td><td class="hint-text">nlchb${v.observedAt ? " · " + escapeHtml(v.observedAt) : ""}</td></tr>`).join("")}
      </tbody></table>` : "";
  const facts = nlChbFacts(r);
  return `<section class="nl-chb"><div class="badge-row">${nlChbBadge(r)} ${nlExportBadge(r)}</div>
    <p class="hint-text">${escapeHtml(t("nlChb.exportHint." + r.export))}</p>
    ${facts.length ? `<p class="hint-text">${escapeHtml(facts.join(" · "))}</p>` : ""}${link}${values}</section>`;
}

// Lijnen van een quay (ndov V232 chb.quay_lines, chb#39): bovenaan de rijperiode van de quay, gemarkeerd als ze
// kort is of binnenkort afloopt (tijdelijke halte?), daaronder per lijn + bestemming de ritten en de periode.
const LINES_SHORT_DAYS = 14;
const LINES_ENDS_SOON_DAYS = 28;

function isoDaysBetween(a, b) {
  return Math.round((Date.parse(b) - Date.parse(a)) / 86400000);
}

function linesPeriod(first, last) {
  if (!first) return t("lines.noDays");
  return first === last ? first : t("lines.period", { from: first, to: last });
}

// Talen van een lijnnaam/bestemming (ndov V262): van de haltenamen, of de vertalingen van de bron zelf (STIB: hoofdletters).
function linesLangs(text, fromStopNames) {
  if (!text) return "";
  return `<br><small class="hint-text" title="${escapeHtml(t(fromStopNames ? "lines.stopNamesHint" : "lines.feedTextHint"))}">${escapeHtml(text)}</small>`;
}

function renderLinesSection(detail) {
  if (!detail.isQuay) return "";
  const rows = detail.lines;
  if (rows?.readError) return `<section class="quay-lines"><p class="error-text">${escapeHtml(t("lines.readError", { error: rows.readError }))}</p></section>`;
  if (!rows?.length) return `<section class="quay-lines"><h3>${escapeHtml(t("lines.heading"))}</h3><p class="hint-text">${escapeHtml(t("lines.none"))}</p></section>`;
  const dated = rows.filter((r) => r.firstDate);
  const first = dated.map((r) => r.firstDate).sort()[0];
  const last = dated.map((r) => r.lastDate).sort().at(-1);
  const today = new Date().toISOString().slice(0, 10);
  const short = first && isoDaysBetween(first, last) < LINES_SHORT_DAYS;
  const endsSoon = last && isoDaysBetween(today, last) <= LINES_ENDS_SOON_DAYS;
  const trips = rows.reduce((n, r) => n + r.trips, 0);
  const badge = short || endsSoon
    ? `<span class="badge loc-reason loc-warn" title="${escapeHtml(t("lines.temporaryHint"))}">${escapeHtml(t(short ? "lines.short" : "lines.endsSoon"))}</span>` : "";
  return collapsibleSection("lines", t("lines.heading"), `<div class="quay-lines">
    <p>${escapeHtml(t("lines.summary", { trips, period: linesPeriod(first, last) }))}</p>
    <table><thead><tr><th>${escapeHtml(t("lines.line"))}</th><th>${escapeHtml(t("lines.destination"))}</th><th>${escapeHtml(t("lines.trips"))}</th><th>${escapeHtml(t("lines.served"))}</th></tr></thead><tbody>${rows.map((r) => `
      <tr>
        <td title="${escapeHtml([r.sourceSchema, r.transportMode].filter(Boolean).join(" · "))}"><strong>${escapeHtml(r.publicCode ?? "")}</strong> ${escapeHtml(r.lineName ?? "")}${linesLangs(r.lineNames, r.lineNameFrom === "stop_names")}</td>
        <td>${r.destinationFrom === "last_stop" ? `<em title="${escapeHtml(t("lines.lastStopHint"))}">${escapeHtml(r.destination ?? "")}</em>` : escapeHtml(r.destination ?? "")}${r.terminatesHere ? ` <span class="badge" title="${escapeHtml(t("lines.terminusHint"))}">${escapeHtml(t("lines.terminus"))}</span>` : ""}${linesLangs(r.destinationNames, r.destinationFrom !== "headsign")}${r.via ? `<br>${escapeHtml(t("lines.via", { via: r.via }))}${linesLangs(r.viaNames, true)}` : ""}</td>
        <td>${r.trips}</td>
        <td>${escapeHtml(linesPeriod(r.firstDate, r.lastDate))}</td>
      </tr>`).join("")}
    </tbody></table>
  </div>`, badge);
}

// Verbergen uit de export (ndov V231 attribuut export_hidden, chb#38): alleen ongebruikte quays verdwijnen uit de
// export; een bediende quay blijft er altijd in, de markering heeft dan geen effect (eigenaar 2026-12-10).
function quayTrips(detail) {
  return Array.isArray(detail.lines) ? detail.lines.reduce((n, r) => n + r.trips, 0) : null;
}

function exportHiddenSuggestion(name) {
  const n = (name ?? "").toLowerCase();
  if (n.includes("netplan")) return t("exportHidden.reason.netplan");
  if (/pull-?(in|out)|inrij|uitrij/.test(n)) return t("exportHidden.reason.depot");
  if (n.includes("dummy")) return t("exportHidden.reason.dummy");
  return "";
}

function exportHiddenForm(suggestion) {
  return `<form class="export-hidden-form" hidden>
      <input type="text" name="reason" required maxlength="200" value="${escapeHtml(suggestion)}" placeholder="${escapeHtml(t("exportHidden.reasonPlaceholder"))}">
      <button type="submit">${escapeHtml(t("exportHidden.hide"))}</button>
    </form>`;
}

function renderExportHiddenSection(detail) {
  const curator = state.me?.curator;
  if (detail.isQuay) {
    const reason = detail.attributes.export_hidden;
    const trips = quayTrips(detail);
    if (!reason && !curator) return "";
    const servedNote = trips > 0 ? `<p class="${reason ? "error-text" : "hint-text"}">${escapeHtml(t(reason ? "exportHidden.inactive" : "exportHidden.servedHint", { n: trips }))}</p>` : "";
    if (reason) {
      return `<section class="export-hidden"><span class="badge loc-reason loc-warn">${escapeHtml(t("exportHidden.badge", { reason }))}</span>
        ${servedNote}
        ${curator ? `<button type="button" class="secondary" id="export-unhide">${escapeHtml(t("exportHidden.unhide"))}</button>` : ""}</section>`;
    }
    return `<section class="export-hidden">
      <button type="button" class="secondary export-hidden-toggle">${escapeHtml(t("exportHidden.hideEllipsis"))}</button>
      ${exportHiddenForm(exportHiddenSuggestion(detail.displayName ?? detail.name))}
      ${servedNote}</section>`;
  }
  const quays = detail.children.filter((c) => c.isQuay);
  if (!curator || !quays.length) return "";
  return `<section class="export-hidden">
    <button type="button" class="secondary export-hidden-toggle">${escapeHtml(t("exportHidden.hideAllEllipsis", { n: quays.length }))}</button>
    ${exportHiddenForm(exportHiddenSuggestion(detail.displayName ?? detail.name))}
    <p class="hint-text">${escapeHtml(t("exportHidden.allHint"))}</p></section>`;
}

function wireExportHidden(detail) {
  const section = document.querySelector("#panel-content .export-hidden");
  if (!section) return;
  section.querySelector(".export-hidden-toggle")?.addEventListener("click", () => {
    section.querySelector(".export-hidden-form").hidden = false;
    section.querySelector(".export-hidden-form input").focus();
  });
  section.querySelector(".export-hidden-form")?.addEventListener("submit", (event) => {
    event.preventDefault();
    const reason = event.target.reason.value.trim();
    if (!reason) return;
    const ids = detail.isQuay ? [detail.id] : detail.children.filter((c) => c.isQuay).map((c) => c.id);
    guarded(async () => {
      for (const id of ids) {
        await apiFetch("/api/stops/" + id + "/attributes/export_hidden", { method: "PUT", body: JSON.stringify({ value: reason }) });
      }
      await selectStop(detail.id);
    });
  });
  document.getElementById("export-unhide")?.addEventListener("click", () => guarded(async () => {
    await apiFetch("/api/stops/" + detail.id + "/attributes/export_hidden", { method: "DELETE" });
    await selectStop(detail.id);
  }));
}

// Werklijst (ndov V233, ~0,16 s): gemarkeerde quays eerst, dan kandidaten op naam; bediende quays apart gemarkeerd.
const exportHiddenView = { filter: "candidates" };
async function openExportHiddenDialog() {
  const filters = ["candidates", "marked", "inactive", "all"];
  showDialog(`
    <h2>${escapeHtml(t("toolbar.exportHidden"))}</h2>
    <p class="hint-text">${escapeHtml(t("exportHidden.dialogHint"))}</p>
    <div id="names-filters">
      <select id="eh-filter">${filters.map((f) => `<option value="${f}"${f === exportHiddenView.filter ? " selected" : ""}>${escapeHtml(t("exportHidden.filter." + f))}</option>`).join("")}</select>
      <span id="eh-count" class="hint-text">${escapeHtml(t("common.loading"))}</span>
    </div>
    <ul id="names-list"></ul>
    <div class="dialog-actions">
      <button type="button" class="secondary" id="eh-map">${escapeHtml(t("place.showOnMap"))}</button>
      <button type="button" class="secondary" id="eh-close">${escapeHtml(t("common.close"))}</button>
    </div>
  `);
  document.getElementById("eh-close").addEventListener("click", closeDialog);
  let rows = [];
  const filtered = () => rows.filter((r) => exportHiddenView.filter === "all"
    || (exportHiddenView.filter === "candidates" && !r.reason)
    || (exportHiddenView.filter === "marked" && r.reason)
    || (exportHiddenView.filter === "inactive" && r.reason && r.trips > 0));

  function render() {
    const list = document.getElementById("names-list");
    if (!list) return;
    const now = filtered();
    document.getElementById("eh-count").textContent = t("exportHidden.count", { n: now.length });
    list.innerHTML = now.map((r) => `
      <li data-id="${r.quayId}">
        <a href="#" class="eh-open">${escapeHtml(r.name)}</a>
        ${r.trips > 0 ? `<span class="badge loc-reason loc-bad">${escapeHtml(t("exportHidden.served", { n: r.trips }))}</span>` : `<span class="badge loc-reason loc-ok">${escapeHtml(t("exportHidden.unserved"))}</span>`}
        ${r.reason
          ? `<span class="hint-text">${escapeHtml(r.reason)}</span> <button type="button" class="secondary eh-unhide">${escapeHtml(t("exportHidden.unhide"))}</button>`
          : `<input type="text" class="eh-reason" maxlength="200" value="${escapeHtml(exportHiddenSuggestion(r.name))}" placeholder="${escapeHtml(t("exportHidden.reasonPlaceholder"))}"> <button type="button" class="eh-hide">${escapeHtml(t("exportHidden.hide"))}</button>`}
      </li>`).join("");
  }

  async function load() {
    rows = await apiFetch("/api/review/export-hidden");
    render();
  }

  document.getElementById("eh-filter").addEventListener("change", (event) => {
    exportHiddenView.filter = event.target.value;
    render();
  });
  document.getElementById("eh-map").addEventListener("click", () => showQuayMarks(filtered().map((r) => r.quayId)));
  document.getElementById("names-list").addEventListener("click", (event) => {
    const li = event.target.closest("li[data-id]");
    if (!li) return;
    const id = Number(li.dataset.id);
    if (event.target.classList.contains("eh-open")) {
      event.preventDefault();
      selectStop(id);
    } else if (event.target.classList.contains("eh-hide")) {
      const reason = li.querySelector(".eh-reason").value.trim();
      if (!reason) { li.querySelector(".eh-reason").focus(); return; }
      guarded(async () => {
        await apiFetch("/api/stops/" + id + "/attributes/export_hidden", { method: "PUT", body: JSON.stringify({ value: reason }) });
        await load();
      });
    } else if (event.target.classList.contains("eh-unhide")) {
      guarded(async () => {
        await apiFetch("/api/stops/" + id + "/attributes/export_hidden", { method: "DELETE" });
        await load();
      });
    }
  });
  await load();
}

// Aliassen (ndov#251, V266/V267): namen die een andere vervoerder voor dezelfde halte gebruikt. alias_<taal> en
// not_alias_<taal> (één afgewezen naam per regel) staan op de StopPlace en gaan via de gewone attribuutroute.
const stopAliasView = { filter: "open" };
async function openStopAliasDialog() {
  const filters = ["open", "set", "dismissed", "all"];
  const inFilter = (r, f) => f === "all" || (f === "set" ? Boolean(r.alias) : f === "dismissed" ? r.dismissed : !r.alias && !r.dismissed);
  showDialog(`
    <h2>${escapeHtml(t("toolbar.stopAliases"))}</h2>
    <p class="hint-text">${escapeHtml(t("stopAliases.dialogHint"))}</p>
    <div id="names-filters">
      <select id="sa-filter">${filters.map((f) => `<option value="${f}"${f === stopAliasView.filter ? " selected" : ""}>${escapeHtml(t("stopAliases.filter." + f))}</option>`).join("")}</select>
      <span id="sa-count" class="hint-text">${escapeHtml(t("common.loading"))}</span>
    </div>
    <ul id="names-list"></ul>
    <div class="dialog-actions">
      <button type="button" class="secondary" id="sa-close">${escapeHtml(t("common.close"))}</button>
    </div>
  `);
  document.getElementById("sa-close").addEventListener("click", closeDialog);
  let rows = [];

  function render() {
    const list = document.getElementById("names-list");
    if (!list) return;
    const now = rows.filter((r) => inFilter(r, stopAliasView.filter));
    document.getElementById("sa-count").textContent = t("stopAliases.count", { n: now.length });
    list.innerHTML = now.map((r) => `
      <li data-index="${rows.indexOf(r)}">
        <a href="#" class="sa-open">${escapeHtml(r.published)}</a> <span class="badge">${escapeHtml(r.lang)}</span>
        <span class="hint-text">${escapeHtml(r.operators.map((o) => t("stopAliases.operator." + o)).join(", "))}: ${escapeHtml(r.sourceName)}</span>
        ${r.alias
          ? `<span class="badge loc-reason loc-ok">${escapeHtml(t("stopAliases.badge", { alias: r.alias }))}</span> <button type="button" class="secondary sa-remove">${escapeHtml(t("stopAliases.remove"))}</button>`
          : r.dismissed
            ? `<span class="badge">${escapeHtml(t("stopAliases.dismissed"))}</span> <button type="button" class="secondary sa-restore">${escapeHtml(t("stopAliases.restore"))}</button>`
            : `<input type="text" class="sa-alias" maxlength="200" value="${escapeHtml(r.candidate)}" aria-label="${escapeHtml(t("stopAliases.label"))}"> <button type="button" class="sa-set">${escapeHtml(t("stopAliases.set"))}</button> <button type="button" class="secondary sa-dismiss">${escapeHtml(t("stopAliases.dismiss"))}</button>`}
      </li>`).join("");
  }

  async function load() {
    rows = await apiFetch("/api/review/stop-aliases");
    render();
  }

  // value null = attribuut weghalen
  const save = (r, key, value) => guarded(async () => {
    await apiFetch("/api/stops/" + r.stopId + "/attributes/" + key + "_" + r.lang,
      value === null ? { method: "DELETE" } : { method: "PUT", body: JSON.stringify({ value }) });
    await load();
  });
  const dismissedNames = (r) => rows.filter((o) => o !== r && o.dismissed && o.stopId === r.stopId && o.lang === r.lang).map((o) => o.candidate);

  document.getElementById("sa-filter").addEventListener("change", (event) => {
    stopAliasView.filter = event.target.value;
    render();
  });
  document.getElementById("names-list").addEventListener("click", (event) => {
    const li = event.target.closest("li[data-index]");
    if (!li) return;
    const r = rows[Number(li.dataset.index)];
    const has = (c) => event.target.classList.contains(c);
    if (has("sa-open")) {
      event.preventDefault();
      selectStop(r.stopId);
    } else if (has("sa-set")) {
      const input = li.querySelector(".sa-alias");
      const alias = input.value.trim();
      if (!alias) { input.focus(); return; }
      save(r, "alias", alias);
    } else if (has("sa-remove")) {
      save(r, "alias", null);
    } else if (has("sa-dismiss")) {
      save(r, "not_alias", [...dismissedNames(r), r.candidate].join("\n"));
    } else if (has("sa-restore")) {
      save(r, "not_alias", dismissedNames(r).join("\n") || null);
    }
  });
  await load();
}

// StopPlace: de plaats(en) van zijn quays; meer dan één plaats expliciet als waarschuwing met de lijst.
function renderStopPlaceLocality(detail, info) {
  const places = info.quays;
  const liveQuays = detail.children.filter((c) => c.isQuay && !c.disabledAt);
  if (!places.length && !liveQuays.length) return "";
  const groups = Map.groupBy(places, (p) => p.code);
  const quayName = (id) => detail.children.find((c) => c.id === id)?.displayName ?? String(id);
  const without = liveQuays.filter((c) => !places.some((p) => p.quayId === c.id)).length;
  const body = groups.size > 1
    ? `<p class="error-text">${escapeHtml(t("locality.splitPlaces"))}</p>
       <ul class="loc-list">${[...groups.values()].map((g) => `<li><strong>${localityHtml(g[0].label)}</strong>: ${escapeHtml(g.map((p) => quayName(p.quayId)).join(", "))}</li>`).join("")}</ul>`
    : groups.size === 1 ? `<div class="loc-place">${localityHtml(places[0].label)}</div>` : "";
  return `<section class="locality">${body}${without ? `<p class="hint-text">${escapeHtml(t("locality.quaysWithout", { n: without }))}</p>` : ""}</section>`;
}

function renderQuayLocality(detail, info) {
  const loc = info.quay;
  if (!loc) return `<section class="locality"><p class="hint-text">${escapeHtml(t("locality.none"))}</p></section>`;
  const curator = state.me.curator;
  // reason: "nl=place_match fr=neighbour_match", of voor de hele quay "no_name" / "no_place".
  const tokens = (loc.reason || "").split(" ").filter(Boolean);
  const reasons = Object.fromEntries(tokens.filter((x) => x.includes("=")).map((x) => x.split("=")));
  const warnings = [loc.error, ...tokens.filter((x) => !x.includes("=")).map((x) => t("locality.reason." + x))].filter(Boolean);
  const langs = LOCALITY_LANGS.filter((l) => detail.attributes["name_" + l] != null || reasons[l] || loc.bareNames[l] != null);
  const options = [...info.options];
  if (loc.code && !options.some((o) => o.code === loc.code)) options.unshift({ code: loc.code, label: loc.label ?? loc.code });
  // Nog niet gecureerd: de plaats die de vervoerder noemt staat voorgeselecteerd, want een kale naam opslaan slaat ook de
  // gekozen plaats op ("TOMBEEK Kerk" werd zo "Overijse, Kerk", ndov #227). Een gemeente staat niet in de lijst: dan de ligging.
  const chosen = options.some((o) => o.code === loc.publishedCode) ? loc.publishedCode : loc.code;
  // De plaats die de vervoerder noemt ("Winterslag") boven de Statbel-ligging (Genk): dezelfde als in published_code (ndov #227).
  const elsewhere = !loc.error && loc.publishedLabel != null && loc.publishedCode !== loc.code;
  const shown = elsewhere ? loc.publishedLabel : loc.label;
  const resetButton = (key) => resetIconButton(t("locality.reset"), `loc-reset" data-key="${key}`);
  const saveButton = saveIconButton();

  const nameRow = (l) => {
    const name = detail.attributes["name_" + l] || "";
    const bare = loc.bareNames[l];
    const how = reasons[l];
    // Het weggelaten prefix gedempt; een gecureerde kale naam die geen staart van de naam is, blijft ongemarkeerd.
    const cut = bare && name.endsWith(bare) && name !== bare ? name.slice(0, name.length - bare.length) : "";
    const nameHtml = cut ? `<span class="loc-prefix">${escapeHtml(cut)}</span>${escapeHtml(bare)}` : escapeHtml(name || "-");
    const target = curator
      ? `<form class="inline-form name-form loc-bare-form" data-lang="${l}">
           <input name="value" value="${escapeHtml(bare ?? "")}" placeholder="${escapeHtml(t("locality.noBare"))}">${saveButton}
           ${loc.bareNameSources[l] === "curated" ? resetButton("bare_name_" + l) : ""}
         </form>`
      : bare != null ? `<strong>${escapeHtml(bare)}</strong>` : `<span class="hint-text">${escapeHtml(t("locality.noBare"))}</span>`;
    return `<dt>${l}</dt><dd>
      <div>${nameHtml} → ${curator ? "" : target}${curatedBadge(loc.bareNameSources[l])}
        ${how ? `<span class="badge loc-reason ${REASON_CLASS[how] ?? ""}" title="${escapeHtml(how)}">${escapeHtml(t("locality.reason." + how))}</span>` : ""}</div>
      ${curator ? target : ""}</dd>`;
  };

  return `
    <section class="locality">
      ${warnings.map((w) => `<p class="error-text">${escapeHtml(w)}</p>`).join("")}
      <div class="loc-place">${shown != null ? localityHtml(shown) : `<span class="error-text">${escapeHtml(loc.code ?? "-")}</span>`}${curatedBadge(loc.source)}
        ${curator && loc.code && !loc.error ? `<button type="button" class="icon-button secondary" id="place-edit-btn" title="${escapeHtml(t("place.edit"))}" aria-label="${escapeHtml(t("place.edit"))}">${svgIcon(PENCIL_ICON, 14, 2)}</button>` : ""}</div>
      ${elsewhere ? `<p class="hint-text">${t("locality.position", { place: localityHtml(loc.label) })}</p>` : ""}
      ${curator ? `
      <form class="inline-form name-form" id="locality-form">
        <select name="code" required>${loc.code ? "" : `<option value="" selected disabled>${escapeHtml(t("locality.choose"))}</option>`}${options.map((o) => `<option value="${escapeHtml(o.code)}"${o.code === chosen ? " selected" : ""}>${escapeHtml(o.label)}</option>`).join("")}</select>
        ${saveButton}${loc.source === "curated" ? resetButton("locality_code") : ""}
      </form>` : ""}
      ${langs.length ? `<dl>${langs.map(nameRow).join("")}</dl>${curator ? `<p class="hint-text">${escapeHtml(t("locality.saveHint"))}</p>` : ""}` : ""}
      <span class="error-text" id="locality-error"></span>
    </section>`;
}

// Alle talen uit chb.quay_names/stop_names, de default van het taalgebied en (curator) waarom die afwijkt.
// Curator: per taal een veld voor attribuut name_<taal> (chb.set_attribute); leeg = de naam uit de bron.
const NAME_LANGS = ["nl", "fr", "de", "en"];
const SAVE_ICON = '<path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"/><path d="M17 21v-8H7v8M7 3v5h8"/>';
const TRASH_ICON = '<path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6M10 11v5M14 11v5"/>';

function renderNamesSection(detail) {
  const names = detail.names || {};
  const curated = Object.fromEntries(Object.entries(detail.attributes || {})
    .filter(([k]) => /^name_[a-z]{2,3}$/.test(k)).map(([k, v]) => [k.slice(5), v]));
  const langs = state.me.curator
    ? [...new Set([...NAME_LANGS, ...Object.keys(names), ...Object.keys(curated)])]
    : Object.keys(names);
  if (!langs.length && !detail.defaultName) return "";
  const row = (lang) => state.me.curator ? `
        <dt>${escapeHtml(lang)}</dt>
        <dd><form class="inline-form name-form" data-lang="${escapeHtml(lang)}">
          <input name="value" value="${escapeHtml(curated[lang] || "")}" placeholder="${escapeHtml(names[lang] || "")}">
          <button type="submit" class="icon-button" title="${escapeHtml(t("common.save"))}" aria-label="${escapeHtml(t("common.save"))}">${svgIcon(SAVE_ICON, 16, 2)}</button>
        </form></dd>`
    : `<dt>${escapeHtml(lang)}</dt><dd>${escapeHtml(names[lang])}</dd>`;
  return `
    <section>
      <h3>${escapeHtml(t("panel.namesHeading"))} ${helpLink("names")}</h3>
      <dl>
        ${langs.map(row).join("")}
        <dt title="${escapeHtml(t("panel.defaultName"))}">${escapeHtml(t("panel.defaultNameShort"))}</dt>
        <dd>${escapeHtml(detail.defaultName || "-")}${detail.defaultLang ? ` <span class="hint-text">(${escapeHtml(detail.defaultLang)})</span>` : ""}</dd>
        ${state.me.curator && detail.nameReason ? `<dt title="${escapeHtml(t("panel.nameReason"))}">${escapeHtml(t("panel.nameReasonShort"))}</dt><dd>${escapeHtml(detail.nameReason)}</dd>` : ""}
      </dl>
      ${state.me.curator ? `<p class="hint-text">${escapeHtml(t("panel.namesEditHint"))}</p><span class="error-text" id="name-error"></span>` : ""}
    </section>`;
}

// Aliassen (ndov V266): de naam die een andere vervoerder gebruikt, attribuut alias_<taal>, één per taal en alleen op
// de StopPlace (de database weigert hem op een quay, vandaar daar een knop naar de StopPlace). NeTEx: AlternativeName.
function renderAliasesSection(detail) {
  const curator = state.me.curator;
  const heading = `<h3>${escapeHtml(t("panel.aliasesHeading"))} ${helpLink("names")}</h3>`;
  if (detail.isQuay) {
    return curator && detail.parentId != null ? `
    <section>
      ${heading}
      <p class="hint-text">${escapeHtml(t("panel.aliasesOnStopPlace"))}</p>
      <button type="button" class="secondary" id="alias-parent-btn">${escapeHtml(t("panel.aliasesGoToStopPlace"))}</button>
    </section>` : "";
  }
  const aliases = Object.fromEntries(Object.entries(detail.attributes || {})
    .filter(([k]) => /^alias_[a-z]{2,3}$/.test(k)).map(([k, v]) => [k.slice(6), v]));
  const langs = curator ? [...new Set([...NAME_LANGS, ...Object.keys(aliases)])] : Object.keys(aliases);
  if (!langs.length) return "";
  const row = (lang) => `<dt>${escapeHtml(lang)}</dt><dd>${curator ? `
        <form class="inline-form name-form alias-form" data-lang="${escapeHtml(lang)}">
          <input name="value" required pattern=".*\\S.*" value="${escapeHtml(aliases[lang] || "")}" aria-label="${escapeHtml(t("panel.aliasesHeading") + " " + lang)}">
          ${saveIconButton()}
          ${aliases[lang] != null ? `<button type="button" class="icon-button secondary alias-delete" title="${escapeHtml(t("panel.aliasDelete"))}" aria-label="${escapeHtml(t("panel.aliasDelete"))}">${svgIcon(TRASH_ICON, 16, 2)}</button>` : ""}
        </form>` : escapeHtml(aliases[lang])}</dd>`;
  return `
    <section>
      ${heading}
      <dl>${langs.map(row).join("")}</dl>
      ${curator ? `<p class="hint-text">${escapeHtml(t("panel.aliasesHint"))}</p><span class="error-text" id="alias-error"></span>` : ""}
    </section>`;
}

// chb#31, ndov V193: externe ids (UIC, DB EVA, DHID, ...). Curated zijn verwijderbaar, afgeleide (uit een feed) niet.
function renderIdentifiersSection(detail) {
  const ids = detail.identifiers || [];
  const level = detail.isQuay ? "quay" : "stop_place";
  const schemes = (state.identifierSchemes || []).filter((s) => s.level === level);
  if (!ids.length && !(state.me.curator && schemes.length)) return "";
  const rows = ids.map((i) => `
    <tr>
      <td>${escapeHtml(i.scheme)}</td>
      <td>${escapeHtml(i.value)}</td>
      <td><span class="badge ${i.origin === "derived" ? "badge-synthetic" : "badge-physical"}" title="${escapeHtml(i.note || "")}">${escapeHtml(t("identifiers.origin." + i.origin))}</span></td>
      <td>${state.me.curator && i.id != null
        ? `<button class="secondary identifier-delete" data-id="${i.id}" data-label="${escapeHtml(i.scheme + ":" + i.value)}">${escapeHtml(t("panel.attrDelete"))}</button>`
        : ""}</td>
    </tr>`).join("");
  const form = state.me.curator && schemes.length ? `
      <form class="inline-form" id="identifier-form">
        <label>${escapeHtml(t("identifiers.scheme"))}
          <select name="scheme">${schemes.map((s) => `<option value="${escapeHtml(s.scheme)}" title="${escapeHtml(s.description)}">${escapeHtml(s.scheme)}</option>`).join("")}</select>
        </label>
        <label>${escapeHtml(t("common.value"))}
          <input name="value" required>
        </label>
        <label>${escapeHtml(t("identifiers.note"))}
          <input name="note">
        </label>
        <button type="submit">${escapeHtml(t("identifiers.add"))}</button>
        <span class="error-text" id="identifier-error"></span>
      </form>` : "";
  return collapsibleSection("identifiers", t("identifiers.heading"), `
      ${ids.length ? `<table><tbody>${rows}</tbody></table>` : `<p class="hint-text">${escapeHtml(t("identifiers.none"))}</p>`}
      ${form}`);
}

/** Client-side voorcontrole met de regex van het schema; de database (UC008) blijft het echte vangnet. */
function identifierError(schemeCode, value) {
  const scheme = (state.identifierSchemes || []).find((s) => s.scheme === schemeCode);
  if (!scheme) return null;
  try {
    if (!new RegExp(scheme.valueRegex).test(value)) return t("identifiers.badValue", { scheme: schemeCode, regex: scheme.valueRegex });
  } catch (ignored) { /* PostgreSQL-regex die JS niet kent: laat de database oordelen */ }
  return null;
}

async function addIdentifier(objectId, scheme, value, note) {
  const error = identifierError(scheme, value);
  if (error) throw new Error(error);
  try {
    await apiFetch("/api/stops/" + objectId + "/identifiers", { method: "POST", body: JSON.stringify({ scheme, value, note: note || null }) });
  } catch (e) {
    if (e.code === "23505") e.message = t("identifiers.taken", { id: `${scheme}:${value}` });
    throw e;
  }
}

async function loadIdentifierSchemes() {
  if (state.me.curator && !state.identifierSchemes) state.identifierSchemes = await apiFetch("/api/review/identifier-schemes");
}

function attributeRow(stopId, key, value) {
  return `
    <tr data-key="${escapeHtml(key)}">
      <td>${escapeHtml(key)}</td>
      <td>${escapeHtml(value)}</td>
      <td>${state.me.curator
        ? `<button class="secondary attr-edit" data-key="${escapeHtml(key)}" data-value="${escapeHtml(value)}">${escapeHtml(t("panel.attrEdit"))}</button>
           <button class="secondary attr-delete" data-key="${escapeHtml(key)}">${escapeHtml(t("panel.attrDelete"))}</button>`
        : ""}</td>
    </tr>`;
}

function renderEditSections(detail) {
  // Een wrapper is een afgeleide schil van zijn quay: de code is daar niet te wijzigen
  // (de database weigert het met UC003 + een verwijzing naar de quay), dus niet eens aanbieden.
  const locked = detail.isWrapper ? " readonly" : "";
  // stop_type hoort bij de StopPlace en is verplicht; een quay heeft er zelf geen (die stuurt null = geen wijziging),
  // behalve in een wrapper: dan is het type dat van de wrapper, en zet het ook de modus van een quay zonder (ndov V215).
  const typeField = (detail.isQuay ? detail.inWrapper : detail.isSynthetic) ? `
        <label>${escapeHtml(t("stopType.label"))} ${helpLink("stopType")}
          <select name="stopType">${stopTypeOptionsHtml(detail.stopType, false)}</select>
        </label>` : "";
  return `
    <section>
      <h3>${escapeHtml(t("panel.editHeading"))}</h3>
      <form class="inline-form" id="edit-form">
${typeField}
        <label>${escapeHtml(t("panel.publicCode"))} ${helpLink("publicCode")}
          <input name="publicCode" value="${escapeHtml(detail.publicCode || "")}"${locked}>
        </label>
        <label${detail.isQuay ? ` title="${escapeHtml(t("panel.moveIsNotMerge"))}"` : ""}>${escapeHtml(t("panel.parentIdLabel"))}
          <input name="parentId" type="number" value="${detail.parentId != null ? detail.parentId : ""}">
        </label>
        ${detail.isQuay ? `<p class="hint-text">${escapeHtml(t("panel.moveIsNotMerge"))}</p>` : ""}
        <button type="button" class="secondary" id="pick-parent">${escapeHtml(t("panel.pickParent"))}</button>
        <button type="submit">${escapeHtml(t("common.save"))}</button>
        <span class="error-text" id="edit-error"></span>
      </form>
    </section>
  `;
}

function formatTimestamp(iso) {
  if (!iso) return "";
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString(getLocale());
}

// Standaard dichtgeklapte sectie; open/dicht blijft bewaard over herrenderen heen (bv. na een attribuut wissen).
const openSections = new Set();
// badge (HTML) staat naast de kop en blijft dus ook dichtgeklapt zichtbaar.
function collapsibleSection(key, heading, body, badge = "") {
  return `<section><details data-section="${key}"${openSections.has(key) ? " open" : ""}>
    <summary><h3>${escapeHtml(heading)}</h3>${badge && ` ${badge}`}</summary>${body}</details></section>`;
}

function renderHistorySection(history) {
  const heading = t("panel.historyHeading");
  if (!history) {
    return collapsibleSection("history", heading, `<p class="hint-text">${escapeHtml(t("panel.historyUnavailable"))}</p>`);
  }
  if (history.length === 0) {
    return collapsibleSection("history", heading, `<p class="hint-text">${escapeHtml(t("panel.historyEmpty"))}</p>`);
  }
  const rows = history.map((entry) => `
    <tr>
      <td>${escapeHtml(formatTimestamp(entry.changedAt))}</td>
      <td>${escapeHtml(entry.changedBy)}</td>
      <td>${escapeHtml(entry.changeType)}</td>
      <td>${escapeHtml(entry.oldValue)} &rarr; ${escapeHtml(entry.newValue)}</td>
      <td>${escapeHtml(entry.note)}</td>
    </tr>`).join("");
  return collapsibleSection("history", heading, `
      <table>
        <thead><tr><th>${escapeHtml(t("panel.historyWhen"))}</th><th>${escapeHtml(t("panel.historyWho"))}</th><th>${escapeHtml(t("panel.historyType"))}</th><th>${escapeHtml(t("panel.historyChange"))}</th><th>${escapeHtml(t("panel.historyNote"))}</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>`);
}

function wirePanelActions(detail) {
  document.getElementById("panel-close").onclick = closePanel;

  document.querySelectorAll("#panel-content details[data-section]").forEach((d) => {
    d.addEventListener("toggle", () => d.open ? openSections.add(d.dataset.section) : openSections.delete(d.dataset.section));
  });

  document.querySelectorAll(".child-row").forEach((row) => {
    row.addEventListener("click", () => selectStop(Number(row.dataset.id)));
  });
  document.querySelectorAll(".duplicate-merge-btn").forEach((btn) => {
    btn.addEventListener("click", (event) => {
      event.stopPropagation(); // niet ook de rij openen
      confirmMerge(Number(btn.dataset.source), Number(btn.dataset.target)).catch(console.error);
    });
  });

  document.getElementById("mode-mismatch-link")?.addEventListener("click", (event) => {
    event.preventDefault();
    openModeMismatchesDialog().catch(console.error);
  });
  const reviewBtn = document.getElementById("review-btn");
  if (reviewBtn) {
    reviewBtn.addEventListener("click", () => guarded(async () => {
      await apiFetch("/api/stops/" + detail.id + "/review", { method: "POST" });
      await selectStop(detail.id);
      await refreshAfterEdit(); // laat de halte meteen verdwijnen als de kaartlaag "nog na te kijken" actief is
    }));
  }
  const unreviewBtn = document.getElementById("unreview-btn");
  if (unreviewBtn) {
    unreviewBtn.addEventListener("click", () => guarded(async () => {
      await apiFetch("/api/stops/" + detail.id + "/review", { method: "DELETE" });
      await selectStop(detail.id);
      await refreshAfterEdit();
    }));
  }

  const moveBtn = document.getElementById("move-location-btn");
  if (moveBtn) {
    moveBtn.addEventListener("click", () => {
      if (state.movingId === detail.id) {
        clearMovedMarker(); // tweede klik = annuleren, net als Esc
        return;
      }
      const props = state.stopsById.get(detail.id);
      if (!props || props.ring) return alert(t("panel.moveNoMarker"));
      const label = moveBtn.textContent;
      startMoveMarker(props, () => {
        moveBtn.textContent = t("panel.moveCancel");
        moveBtn.classList.add("active");
      }, () => {
        moveBtn.textContent = label;
        moveBtn.classList.remove("active");
      });
    });
  }

  const resetBtn = document.getElementById("reset-location-btn");
  if (resetBtn) {
    resetBtn.addEventListener("click", async () => {
      if (!confirm(t("panel.resetLocationConfirm"))) return;
      try {
        await apiFetch("/api/stops/" + detail.id + "/reset-location", { method: "POST" });
        await selectStop(detail.id);
        await refreshAfterEdit();
      } catch (e) {
        showError(e);
      }
    });
  }

  const recomputeBtn = document.getElementById("recompute-location-btn");
  if (recomputeBtn) {
    recomputeBtn.addEventListener("click", async () => {
      try {
        await apiFetch("/api/stops/" + detail.id + "/recompute-location", { method: "POST" });
        await selectStop(detail.id);
        await refreshAfterEdit(); // marker verplaatst zich mee op de kaart
      } catch (e) {
        showError(e);
      }
    });
  }

  const deleteBtn = document.getElementById("delete-btn");
  if (deleteBtn) {
    deleteBtn.addEventListener("click", async () => {
      if (!confirm(t("panel.deleteConfirm", { name: detail.displayName }))) return;
      try {
        await apiFetch("/api/stops/" + detail.id, { method: "DELETE" });
        closePanel();
        await refreshAfterEdit();
      } catch (e) {
        showError(e);
      }
    });
  }
  const restoreBtn = document.getElementById("restore-btn");
  if (restoreBtn) {
    restoreBtn.addEventListener("click", () => guarded(async () => {
      await apiFetch("/api/stops/" + detail.id + "/restore", { method: "POST" });
      await selectStop(detail.id);
      await refreshAfterEdit();
    }));
  }

  document.querySelectorAll(".attr-delete").forEach((btn) => {
    btn.addEventListener("click", () => guarded(async () => {
      if (!confirm(t("panel.attrDeleteConfirm", { key: btn.dataset.key }))) return;
      await apiFetch("/api/stops/" + detail.id + "/attributes/" + encodeURIComponent(btn.dataset.key), { method: "DELETE" });
      await selectStop(detail.id);
    }));
  });

  document.getElementById("streetview-btn")?.addEventListener("click", () => openStreetViewDialog(detail));

  // Leeg opslaan = curatornaam weg, de bronnaam geldt weer.
  // Plaats: via chb.set_attribute/delete_attribute (markeert als nagekeken); "terug naar afgeleid" = de gecureerde sleutel wissen.
  const localityWrite = (key, init) => async (event) => {
    event.preventDefault();
    const errorEl = document.getElementById("locality-error");
    errorEl.textContent = "";
    const request = init(event);
    if (!request) return;
    try {
      await apiFetch("/api/stops/" + detail.id + "/attributes/" + key(event), request);
      await selectStop(detail.id);
    } catch (e) {
      showActionError(errorEl, e);
    }
  };
  document.getElementById("locality-form")?.addEventListener("submit", localityWrite(() => "locality_code",
    (e) => ({ method: "PUT", body: JSON.stringify({ value: e.target.elements.code.value }) })));
  // Leeg = geen eigen kale naam: een gecureerde wissen, anders niets te doen.
  const clearBareName = localityWrite((e) => "bare_name_" + e.target.dataset.lang,
    (e) => detail.localityInfo.quay.bareNameSources[e.target.dataset.lang] === "curated" ? { method: "DELETE" } : null);
  document.querySelectorAll(".loc-bare-form").forEach((form) => form.addEventListener("submit", async (event) => {
    const name = form.elements.value.value.trim();
    if (!name) return clearBareName(event);
    event.preventDefault();
    const placeForm = document.getElementById("locality-form");
    if (!placeForm.reportValidity()) return;
    const errorEl = document.getElementById("locality-error");
    errorEl.textContent = "";
    try {
      await apiFetch("/api/stops/" + detail.id + "/locality-name", { method: "PUT",
        body: JSON.stringify({ code: placeForm.elements.code.value, lang: form.dataset.lang, name }) });
      await refreshAfterEdit();
      await selectStop(detail.id);
    } catch (e) {
      showActionError(errorEl, e);
    }
  }));
  document.getElementById("place-edit-btn")?.addEventListener("click", () => openPlaceDialog(detail.localityInfo.quay.publishedCode ?? detail.localityInfo.quay.code));
  document.querySelectorAll(".loc-reset").forEach((button) => button.addEventListener("click", localityWrite(
    () => button.dataset.key, () => ({ method: "DELETE" }))));

  document.querySelectorAll(".name-form:not(.loc-bare-form):not(.alias-form):not(#locality-form)").forEach((form) => {
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const errorEl = document.getElementById("name-error");
      errorEl.textContent = "";
      const key = "name_" + form.dataset.lang;
      const value = form.elements.value.value.trim();
      try {
        if (value) {
          await apiFetch("/api/stops/" + detail.id + "/attributes/" + key, { method: "PUT", body: JSON.stringify({ value }) });
        } else if (detail.attributes[key] != null) {
          await apiFetch("/api/stops/" + detail.id + "/attributes/" + key, { method: "DELETE" });
        } else {
          return;
        }
        await refreshAfterEdit();
        await selectStop(detail.id);
      } catch (e) {
        showActionError(errorEl, e);
      }
    });
  });

  document.getElementById("alias-parent-btn")?.addEventListener("click", () => guarded(() => selectStop(detail.parentId)));
  document.querySelectorAll(".alias-form").forEach((form) => {
    const write = async (init) => {
      const errorEl = document.getElementById("alias-error");
      errorEl.textContent = "";
      try {
        await apiFetch("/api/stops/" + detail.id + "/attributes/alias_" + form.dataset.lang, init);
        await selectStop(detail.id);
      } catch (e) {
        showActionError(errorEl, e);
      }
    };
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      write({ method: "PUT", body: JSON.stringify({ value: form.elements.value.value.trim() }) });
    });
    form.querySelector(".alias-delete")?.addEventListener("click", () => write({ method: "DELETE" }));
  });

  const editForm = document.getElementById("edit-form");
  if (editForm) {
    document.getElementById("pick-parent").addEventListener("click", () => {
      startPicking((id, label) => {
        editForm.elements.parentId.value = id;
      });
    });
    editForm.addEventListener("submit", async (event) => {
      event.preventDefault();
      const errorEl = document.getElementById("edit-error");
      errorEl.textContent = "";
      const parentIdRaw = editForm.elements.parentId.value;
      const parentId = parentIdRaw === "" ? null : Number(parentIdRaw);
      if (parentId != null) {
        const cycleError = checkForCycle(detail.id, parentId);
        if (cycleError) {
          errorEl.textContent = cycleError;
          return;
        }
      }
      const body = {
        name: detail.name, // stop.name is alleen nog een vangnet; namen per taal in het blok "Namen"
        stopType: editForm.elements.stopType ? editForm.elements.stopType.value || null : null,
        publicCode: editForm.elements.publicCode.value || null,
        parentId,
      };
      const save = async () => {
        await apiFetch("/api/stops/" + detail.id, { method: "PATCH", body: JSON.stringify(body) });
        await refreshAfterEdit();
        await selectStop(detail.id);
      };
      try {
        const twin = detail.isQuay && parentId != null && parentId !== detail.parentId
          ? await findTwinQuay(detail, parentId) : null;
        if (twin) confirmMoveOntoTwin(detail, twin, save);
        else await save();
      } catch (e) {
        showActionError(errorEl, e);
      }
    });
  }

  const attrForm = document.getElementById("attr-form");
  if (attrForm) {
    // Wijzigen = hetzelfde upsert-formulier, vooraf ingevuld.
    document.querySelectorAll(".attr-edit").forEach((btn) => {
      btn.addEventListener("click", () => {
        attrForm.elements.key.value = btn.dataset.key;
        attrForm.elements.value.value = btn.dataset.value;
        attrForm.scrollIntoView({ block: "nearest" });
        attrForm.elements.value.focus();
        attrForm.elements.value.select();
      });
    });
    attrForm.addEventListener("submit", async (event) => {
      event.preventDefault();
      const errorEl = document.getElementById("attr-error");
      errorEl.textContent = "";
      const key = attrForm.elements.key.value;
      const value = attrForm.elements.value.value;
      try {
        await apiFetch("/api/stops/" + detail.id + "/attributes/" + encodeURIComponent(key), {
          method: "PUT",
          body: JSON.stringify({ value }),
        });
        await selectStop(detail.id);
      } catch (e) {
        showActionError(errorEl, e);
      }
    });
  }

  document.querySelectorAll(".identifier-delete").forEach((btn) => {
    btn.addEventListener("click", () => guarded(async () => {
      if (!confirm(t("identifiers.deleteConfirm", { id: btn.dataset.label }))) return;
      await apiFetch("/api/identifiers/" + btn.dataset.id, { method: "DELETE" });
      await selectStop(detail.id);
    }));
  });
  const identifierForm = document.getElementById("identifier-form");
  if (identifierForm) {
    identifierForm.addEventListener("submit", async (event) => {
      event.preventDefault();
      const errorEl = document.getElementById("identifier-error");
      errorEl.textContent = "";
      const f = identifierForm.elements;
      try {
        await addIdentifier(detail.id, f.scheme.value, f.value.value.trim(), f.note.value.trim());
        await selectStop(detail.id);
      } catch (e) {
        showActionError(errorEl, e);
      }
    });
  }

  const promoteBtn = document.getElementById("promote-btn");
  if (promoteBtn) {
    promoteBtn.addEventListener("click", () => openPromoteDialog(detail));
  }
}

/**
 * Wrapper promoveren: de StopPlace krijgt een eigen (verplichte) naam en volgt zijn quay daarna niet
 * meer (chb.promote_wrapper). Terugzetten kan niet stilzwijgend, dus eerst een expliciete bevestiging.
 */
function openPromoteDialog(detail) {
  showDialog(`
    <h2>${escapeHtml(t("promote.heading"))}</h2>
    <p>${escapeHtml(t("promote.explain"))}</p>
    <form class="inline-form" id="promote-form">
      <label>${escapeHtml(t("promote.nameLabel"))}
        <input name="name" value="${escapeHtml(detail.displayName)}" required>
      </label>
      <span class="error-text" id="promote-error"></span>
      <div class="dialog-actions">
        <button type="button" class="secondary" id="promote-cancel">${escapeHtml(t("common.cancel"))}</button>
        <button type="submit">${escapeHtml(t("promote.submit"))}</button>
      </div>
    </form>
  `);
  document.getElementById("promote-cancel").addEventListener("click", closeDialog);
  document.getElementById("promote-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    try {
      await apiFetch("/api/stops/" + detail.id + "/promote-wrapper", {
        method: "POST",
        body: JSON.stringify({ name: event.target.elements.name.value }),
      });
      closeDialog();
      await refreshAfterEdit();
      await selectStop(detail.id);
    } catch (e) {
      showActionError(document.getElementById("promote-error"), e);
    }
  });
}

/**
 * Client-side cirkel-preventie (build-instruction.md §3.2): loopt van de voorgestelde parent
 * omhoog naar de wortel. Komt movingId daarbij tegen, dan zou de herparenting die halte onder
 * zichzelf of een eigen afstammeling hangen. De database-trigger blijft het echte vangnet.
 */
function checkForCycle(movingId, candidateParentId) {
  if (candidateParentId === movingId) {
    return t("error.selfParent");
  }
  let current = candidateParentId;
  const seen = new Set();
  while (current != null) {
    if (current === movingId) {
      return t("error.parentIsDescendant");
    }
    if (seen.has(current)) break; // defensief, voorkomt een oneindige lus bij al-corrupte data
    seen.add(current);
    const parentStop = state.stopsById.get(current);
    current = parentStop ? parentStop.parentId : null;
  }
  return null;
}

// --- "Kies een halte"-modus (parent kiezen, target kiezen) ------------------

function startPicking(callback) {
  state.pickCallback = callback;
  alert(t("picking.hint"));
}

// --- Nieuwe groeperingsknoop --------------------------------------------------

function wireCreateNode() {
  document.getElementById("btn-new-node").addEventListener("click", () => openCreateDialog());
}

/** prefill: {name, stopType, lat, lon}; onCreated(id) na een geslaagde aanmaak (i.p.v. enkel sluiten). */
function openCreateDialog(prefill = {}, onCreated = null) {
  showDialog(`
    <h2>${escapeHtml(t("create.heading"))}</h2>
    <form class="inline-form" id="create-form">
      <label>${escapeHtml(t("common.name"))}
        <input name="name" value="${escapeHtml(prefill.name || "")}" required>
      </label>
      <label>${escapeHtml(t("stopType.label"))} ${helpLink("stopType")}
        <select name="stopType" required>${stopTypeOptionsHtml(prefill.stopType || "onstreetBus", false)}</select>
      </label>
      <label>${escapeHtml(t("create.parentIdOptional"))}
        <input name="parentId" type="number">
      </label>
      <button type="button" class="secondary" id="create-pick-parent">${escapeHtml(t("panel.pickParent"))}</button>
      <label>${escapeHtml(t("create.latOptional"))}
        <input name="lat" type="number" step="any" value="${prefill.lat ?? ""}">
      </label>
      <label>${escapeHtml(t("create.lonOptional"))}
        <input name="lon" type="number" step="any" value="${prefill.lon ?? ""}">
      </label>
      <span class="error-text" id="create-error"></span>
      <div class="dialog-actions">
        <button type="button" class="secondary" id="create-cancel">${escapeHtml(t("common.cancel"))}</button>
        <button type="submit">${escapeHtml(t("common.create"))}</button>
      </div>
    </form>
  `);
  const form = document.getElementById("create-form");
  document.getElementById("create-cancel").addEventListener("click", closeDialog);
  document.getElementById("create-pick-parent").addEventListener("click", () => {
    startPicking((id) => { form.elements.parentId.value = id; });
  });
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const errorEl = document.getElementById("create-error");
    const baseBody = {
      name: form.elements.name.value,
      stopType: form.elements.stopType.value,
      parentId: form.elements.parentId.value ? Number(form.elements.parentId.value) : null,
      lat: form.elements.lat.value ? Number(form.elements.lat.value) : null,
      lon: form.elements.lon.value ? Number(form.elements.lon.value) : null,
    };
    const submit = async (allowDuplicateName) => {
      const created = await apiFetch("/api/stops", {
        method: "POST",
        body: JSON.stringify(Object.assign({}, baseBody, { allowDuplicateName })),
      });
      closeDialog();
      await refreshAfterEdit();
      if (onCreated && created) await onCreated(created.id);
    };
    try {
      await submit(false);
    } catch (e) {
      if (e.code === "UC001") {
        if (await confirmDuplicateName(baseBody.name)) {
          try {
            await submit(true);
          } catch (e2) {
            showError(e2);
          }
        }
      } else {
        showActionError(errorEl, e);
      }
    }
  });
}

// --- Groeperen (zelfde presentatie-punt, blijven onderliggend apart bestaan) ----------------

function wireGroupMode() {
  const btn = document.getElementById("btn-group-mode");
  btn.addEventListener("click", () => {
    if (state.group.active) {
      exitGroupMode();
      return;
    }
    exitMergeMode();
    state.group.active = true;
    state.group.pickedIds = [];
    btn.classList.add("active");
    document.getElementById("group-status").hidden = false;
    updateGroupStatus();
  });
  document.getElementById("group-confirm-btn").addEventListener("click", () => openGroupDialog(state.group.pickedIds));
}

function exitGroupMode() {
  state.group.active = false;
  state.group.pickedIds = [];
  document.getElementById("btn-group-mode").classList.remove("active");
  document.getElementById("group-status").hidden = true;
  document.getElementById("group-confirm-btn").hidden = true;
}

function handleGroupPick(id) {
  if (!state.group.pickedIds.includes(id)) {
    state.group.pickedIds.push(id);
  }
  updateGroupStatus();
}

function updateGroupStatus() {
  const status = document.getElementById("group-status");
  const confirmBtn = document.getElementById("group-confirm-btn");
  const picked = state.group.pickedIds;
  if (picked.length === 0) {
    status.textContent = t("group.pickHint");
  } else {
    const names = picked.map(pickLabel).join(", ");
    status.textContent = t("group.pickedCount", { count: picked.length, names });
  }
  confirmBtn.hidden = picked.length < 2;
}

// after: terug naar het voorstellenoverzicht, met grouped = of er gegroepeerd is.
async function openGroupDialog(picked, after = null) {
  // Niet via state.stopsById lezen: daar staat enkel wat op de kaart staat, maar een halte kan ook
  // via zoeken gekozen zijn. Rechtstreeks ophalen dekt beide gevallen en levert meteen ook de bronnen.
  const details = await Promise.all(picked.map((id) => apiFetch("/api/stops/" + id)));
  const defaultName = details[0]?.displayName || "";
  // Alleen wrappers (losse haltes zonder eigen StopPlace) -> hun quays worden één nieuwe StopPlace (de
  // klassieke "twee perrons aan weerszijden"); anders (echte StopPlaces erbij) groeperen StopPlaces onder een nieuwe general.
  const quayIds = details.map(resolveQuayId);
  const isLoose = (d) => d.isWrapper || d.isQuay;
  // Losse haltes samen met echte StopPlaces: niet stil als general groeperen (dan komen wrappers onder een
  // general, issue #4). Quays horen eerst in een monomodale StopPlace; die kan daarna onder de general.
  if (details.some(isLoose) && !details.every(isLoose)) {
    const loose = details.filter(isLoose).map((d) => `<li>${escapeHtml(d.displayName)}</li>`).join("");
    showDialog(`
      <h2>${escapeHtml(t("toolbar.groupStops"))} ${helpLink("general")}</h2>
      <p class="error-text">${escapeHtml(t("group.mixedRefused"))}</p>
      <ul>${loose}</ul>
      <div class="dialog-actions">
        <button type="button" id="group-mixed-close">${escapeHtml(t("common.close"))}</button>
      </div>
    `);
    document.getElementById("group-mixed-close").addEventListener("click", closeDialog);
    return;
  }
  const groupsQuays = details.every(isLoose) && quayIds.every((q) => q != null);
  const groupIds = groupsQuays ? quayIds : picked;
  // De modus van een wrapper kan afwijken van die van zijn quay; gegroepeerd wordt de quay, dus die telt.
  const modeHolder = (d) => (groupsQuays && !d.isQuay ? d.children.find((c) => c.id === resolveQuayId(d)) : d);
  // Quays: hoofdmodus per quay, zoals chb.stop_place_mode_mismatch (ndov V149). Een general krijgt zijn modus
  // uit de kinderen (V138), maar het type kiest de curator: stel het voor.
  const modes = [...new Set(details.flatMap((d) => {
    const h = modeHolder(d);
    return groupsQuays ? [h.transportMode] : [h.transportMode, ...(h.otherTransportModes || [])];
  }).filter(Boolean))];
  const mode = dominantMode(modes);
  const modeConflict = groupsQuays && modes.length > 1;
  const suggestedType = modeConflict ? null : MODE_TO_STOP_TYPE[mode] || null;
  const listHtml = details.map((d) => {
    const sourceCodes = d.sources.map((s) => `${s.sourceSchema}:${s.sourceId}`).join(", ");
    return `
    <li>${modeBadges(modeHolder(d))} ${escapeHtml(d.displayName)}${d.publicCode ? " (" + escapeHtml(d.publicCode) + ")" : ""}
      ${sourceCodes ? ` <span class="search-result-code">${escapeHtml(sourceCodes)}</span>` : ""}</li>
  `;
  }).join("");

  showDialog(`
    <h2>${escapeHtml(t("toolbar.groupStops"))} ${helpLink(groupsQuays ? "group" : "general")}</h2>
    <p>${escapeHtml(t(groupsQuays ? "group.explainQuays" : "group.explainStopPlaces", { count: picked.length }))}</p>
    ${!groupsQuays && modes.length === 1 ? `<p class="error-text">${escapeHtml(t("group.singleModeWarn", { mode }))}</p>` : ""}
    ${modeConflict ? `<p class="error-text">${escapeHtml(t("group.modeConflictWarn", { modes: modes.join(", ") }))}</p>` : ""}
    ${groupsQuays
      ? (suggestedType ? `<p class="hint-text">${escapeHtml(t("group.quayTypeSuggested", { mode, type: stopTypeLabel(suggestedType) }))}</p>` : "")
      : `<p class="hint-text">${escapeHtml(t("group.typeRule"))}${suggestedType ? " " + escapeHtml(t("group.typeSuggested", { mode, type: stopTypeLabel(suggestedType) })) : ""}</p>`}
    <ul>${listHtml}</ul>
    <form class="inline-form" id="group-form">
      <label>${escapeHtml(t("group.nameLabel"))}
        <input name="name" value="${escapeHtml(defaultName)}" required>
      </label>
      <label>${escapeHtml(t("group.typeLabel"))} ${helpLink("stopType")}
        <select name="stopType" required>${suggestedType ? "" : `<option value="" selected disabled>${escapeHtml(t("group.typeChoose"))}</option>`}${stopTypeOptionsHtml(suggestedType, false)}</select>
      </label>
      <span class="error-text" id="group-error"></span>
      <div class="dialog-actions">
        <button type="button" class="secondary" id="group-dialog-cancel">${escapeHtml(t("common.cancel"))}</button>
        <button type="submit">${escapeHtml(t("group.confirmSubmit"))}</button>
      </div>
    </form>
  `);
  document.getElementById("group-dialog-cancel").addEventListener("click", () => {
    closeDialog();
    after?.(false);
  });
  document.getElementById("group-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const errorEl = document.getElementById("group-error");
    const name = event.target.elements.name.value;
    const baseBody = {
      stopIds: groupIds,
      name,
      stopType: event.target.elements.stopType.value || null,
      lat: null,
      lon: null,
    };
    const submit = async (allowDuplicateName) => {
      await apiFetch("/api/stops/group", {
        method: "POST",
        body: JSON.stringify(Object.assign({}, baseBody, { allowDuplicateName })),
      });
      closeDialog();
      closePanel();
      exitGroupMode();
      await refreshAfterEdit();
      after?.(true);
    };
    try {
      await submit(false);
    } catch (e) {
      // UC001 = er bestaat al een gelijknamige groeperingsknoop; de curator mag annuleren of toch
      // doorgaan (chb.cur_guard_duplicate_name in de database). Andere 409's (lock/deadlock) zijn
      // gewone fouten met een "probeer opnieuw"-melding.
      if (e.code === "UC001") {
        if (await confirmDuplicateName(name)) {
          try {
            await submit(true);
          } catch (e2) {
            showError(e2);
          }
        } else {
          after?.(false);
        }
      } else {
        showActionError(errorEl, e);
      }
    }
  });
}

// --- Samenvoegen -----------------------------------------------------------

function renderMergeStatus() {
  const status = document.getElementById("merge-status");
  if (state.merge.sourceId == null) {
    status.textContent = t("merge.startHint");
  } else {
    const name = pickLabel(state.merge.sourceId);
    status.textContent = t("merge.sourcePicked", { name });
  }
}

function wireMergeMode() {
  const btn = document.getElementById("btn-merge-mode");
  const status = document.getElementById("merge-status");
  btn.addEventListener("click", () => {
    if (state.merge.active) {
      exitMergeMode();
      return;
    }
    exitGroupMode();
    state.merge.active = true;
    state.merge.sourceId = null;
    state.merge.targetId = null;
    btn.classList.add("active");
    status.hidden = false;
    renderMergeStatus();
  });
}

function exitMergeMode() {
  state.merge.active = false;
  state.merge.sourceId = null;
  state.merge.targetId = null;
  document.getElementById("btn-merge-mode").classList.remove("active");
  document.getElementById("merge-status").hidden = true;
}

function handleMergePick(id) {
  if (state.merge.sourceId == null) {
    state.merge.sourceId = id;
    renderMergeStatus();
    return;
  }
  state.merge.targetId = id;
  const sourceId = state.merge.sourceId;
  const targetId = state.merge.targetId;
  exitMergeMode();
  confirmMerge(sourceId, targetId);
}

/**
 * De kaart toont StopPlaces, maar samenvoegen (duplicaten uit meerdere bronfeeds) werkt op quays
 * (chb.merge_quays). Een quay is zichzelf; een wrapper vertaalt naar zijn ene quay; een echte
 * StopPlace heeft er meerdere en is dus niet eenduidig (null).
 */
function resolveQuayId(detail) {
  if (detail.isQuay) return detail.id;
  if (detail.isWrapper) {
    const quays = detail.children.filter((c) => c.isQuay);
    if (quays.length === 1) return quays[0].id;
  }
  return null;
}

/**
 * Vervoerder van een bron: bmc_tec = tec, delijn_opendata = delijn. Mergen over vervoerders heen mag
 * sinds V135 (ndov#70), maar alleen voor dezelfde fysieke paal (Business Rules CHB §6).
 */
function operatorsDiffer(a, b) {
  const ops = (d) => new Set(d.sources.map((s) => s.sourceSchema.replace(/^bmc_/, "").replace(/_opendata$/, "")));
  const all = new Set([...ops(a), ...ops(b)]);
  return ops(a).size > 0 && ops(b).size > 0 && all.size > 1;
}

// --- Dubbele quays (chb#22) -------------------------------------------------
// Twee levende quays met een gemeenschappelijk bron-haltenummer zijn dezelfde paal. Dat ontstaat als een curator
// de tweeling-quay naar de StopPlace verplaatst i.p.v. samenvoegt. Voorstel: de jongste (hoogste id) gaat op in
// de oudste, die al in de StopPlace zat. Naam + afstand is geen criterium: TEC-palen aan weerszijden van de
// straat en NMBS-perrons liggen even dicht bij elkaar en hebben geen haltenummer.

const sharesStopCode = (codesA, codesB) => codesA.some((code) => codesB.includes(code));
const isLiveQuay = (c) => c.isQuay && !c.disabledAt;

/** Map dubbel-quay-id -> te behouden quay-id, binnen de kinderen van één StopPlace. */
function duplicateQuaysAmong(children) {
  const live = children.filter(isLiveQuay).sort((a, b) => a.id - b.id);
  const result = new Map();
  live.forEach((c, i) => {
    const keep = live.slice(0, i).find((k) => sharesStopCode(k.sourceStopCodes, c.sourceStopCodes));
    if (keep) result.set(c.id, keep.id);
  });
  return result;
}

function duplicateBadge(child, keepId) {
  if (keepId == null) return "";
  const badge = ` <span class="badge badge-duplicate" title="${escapeHtml(t("duplicateQuays.hint"))}">${escapeHtml(t("duplicateQuays.badge", { id: keepId }))}</span>`;
  return state.me.curator
    ? `${badge} <button type="button" class="secondary duplicate-merge-btn" data-source="${child.id}" data-target="${keepId}">${escapeHtml(t("duplicateQuays.merge"))}</button>`
    : badge;
}

/** Levende quay in de doel-StopPlace met een haltenummer van deze quay, of null. */
async function findTwinQuay(quay, targetStopId) {
  const codes = quay.sources.map((s) => s.sourceStopCode).filter(Boolean);
  if (!codes.length) return null;
  const target = await apiFetch("/api/stops/" + targetStopId);
  return target.children.find((c) => isLiveQuay(c) && c.id !== quay.id && sharesStopCode(c.sourceStopCodes, codes)) || null;
}

function confirmMoveOntoTwin(quay, twin, save) {
  showDialog(`
    <h2>${escapeHtml(t("duplicateQuays.moveTitle"))} ${helpLink("merge")}</h2>
    <p>${escapeHtml(t("duplicateQuays.moveWarning", { quay: quay.id, twin: twin.id, name: twin.displayName, codes: twin.sourceStopCodes.join(", ") }))}</p>
    <span class="error-text" id="move-error"></span>
    <div class="dialog-actions">
      <button type="button" class="secondary" id="move-cancel">${escapeHtml(t("common.cancel"))}</button>
      <button type="button" class="secondary" id="move-anyway">${escapeHtml(t("duplicateQuays.moveAnyway"))}</button>
      <button type="button" id="move-merge">${escapeHtml(t("duplicateQuays.mergeInstead", { id: twin.id }))}</button>
    </div>
  `);
  document.getElementById("move-cancel").addEventListener("click", closeDialog);
  document.getElementById("move-anyway").addEventListener("click", async () => {
    try {
      await save();
      closeDialog();
    } catch (e) {
      showActionError(document.getElementById("move-error"), e);
    }
  });
  document.getElementById("move-merge").addEventListener("click", () => confirmMerge(quay.id, twin.id).catch(console.error));
}

async function confirmMerge(pickedSourceId, pickedTargetId) {
  const [source, target] = await Promise.all([
    apiFetch("/api/stops/" + pickedSourceId),
    apiFetch("/api/stops/" + pickedTargetId),
  ]);
  const sourceId = resolveQuayId(source);
  const targetId = resolveQuayId(target);
  if (sourceId == null || targetId == null) {
    alert(t("merge.needQuay"));
    return;
  }
  if (sourceId === targetId) {
    alert(t("merge.sameStop"));
    return;
  }
  const sourceFeeds = source.sources.map((s) => `${s.sourceSchema}:${s.sourceId} (${s.sourceName})`).join(", ") || t("common.none");
  const targetFeeds = target.sources.map((s) => `${s.sourceSchema}:${s.sourceId} (${s.sourceName})`).join(", ") || t("common.none");
  showDialog(`
    <h2>${escapeHtml(t("toolbar.mergeStops"))} ${helpLink("merge")}</h2>
    <p>${t("merge.explain1", { source: escapeHtml(source.displayName), sourceFeeds: escapeHtml(sourceFeeds), target: escapeHtml(target.displayName), targetFeeds: escapeHtml(targetFeeds) })}</p>
    <p>${t("merge.explain2", { source: escapeHtml(source.displayName), target: escapeHtml(target.displayName) })}</p>
    ${operatorsDiffer(source, target) ? `<p class="error-text">${t("merge.crossOperator")}</p>` : ""}
    <span class="error-text" id="merge-error"></span>
    <div class="dialog-actions">
      <button type="button" class="secondary" id="merge-cancel">${escapeHtml(t("common.cancel"))}</button>
      <button type="button" id="merge-confirm">${escapeHtml(t("merge.confirmSubmit"))}</button>
    </div>
  `);
  document.getElementById("merge-cancel").addEventListener("click", closeDialog);
  document.getElementById("merge-confirm").addEventListener("click", async () => {
    const errorEl = document.getElementById("merge-error");
    try {
      await apiFetch("/api/stops/" + sourceId + "/merge", {
        method: "POST",
        body: JSON.stringify({ targetId }),
      });
      closeDialog();
      closePanel();
      await refreshAfterEdit();
    } catch (e) {
      showActionError(errorEl, e);
    }
  });
}

// --- Doorlichtingsrapport ----------------------------------------------------
// "Nagekeken" wordt bijgehouden als een gereserveerde chb.stop_attribute-sleutel (server-side,
// zie StopEditController#markReviewed) — een halte zonder die sleutel is per definitie nog niet
// bekeken, dus nieuwe haltes verschijnen hier vanzelf, zonder extra werk.

function wireReport() {
  document.getElementById("btn-report").addEventListener("click", openReportDialog);
  document.getElementById("btn-duplicate-names").addEventListener("click", openDuplicateNamesDialog);
  document.getElementById("btn-name-issues").addEventListener("click", openNameIssuesDialog);
  document.getElementById("btn-tec-cities").addEventListener("click", openTecCitiesDialog);
  document.getElementById("btn-multimode-quays").addEventListener("click", openMultimodeQuaysDialog);
  document.getElementById("btn-streetview").addEventListener("click", openStreetViewReportDialog);
  document.getElementById("btn-location-suspects").addEventListener("click", openLocationSuspectsDialog);
  document.getElementById("btn-source-spread").addEventListener("click", openSourceSpreadDialog);
  document.getElementById("btn-locality-issues").addEventListener("click", () => guarded(openLocalityIssuesDialog));
  document.getElementById("btn-locality-prefixes").addEventListener("click", () => guarded(openLocalityPrefixDialog));
  document.getElementById("btn-locality-names").addEventListener("click", () => guarded(openLocalityNamesDialog));
  document.getElementById("btn-missing-place-names").addEventListener("click", () => guarded(openMissingPlaceNamesDialog));
  document.getElementById("btn-mode-mismatches").addEventListener("click", openModeMismatchesDialog);
  document.getElementById("btn-brussels-names").addEventListener("click", openBrusselsNamesDialog);
  document.getElementById("btn-duplicate-quays").addEventListener("click", openDuplicateQuaysDialog);
  document.getElementById("btn-group-candidates").addEventListener("click", openGroupCandidatesDialog);
  document.getElementById("btn-rail-uic").addEventListener("click", openRailUicDialog);
  document.getElementById("btn-identifiers").addEventListener("click", openIdentifiersDialog);
  document.getElementById("btn-nl-chb").addEventListener("click", () => guarded(openNlChbDialog));
  document.getElementById("btn-export-hidden").addEventListener("click", () => guarded(openExportHiddenDialog));
  document.getElementById("btn-stop-aliases").addEventListener("click", () => guarded(openStopAliasDialog));
  document.getElementById("btn-epiap").addEventListener("click", () => guarded(openEpiapDialog));
  // Rapporten- en kaartmenu: dicht bij een klik op een keuze of ernaast, en met Escape.
  const menus = document.querySelectorAll("#toolbar .toolbar-menu");
  document.addEventListener("click", (event) => {
    for (const menu of menus) if (!menu.contains(event.target) || event.target.closest(".toolbar-menu-items")) menu.open = false;
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") for (const menu of menus) menu.open = false;
  });
}

function applyMapLayerUi() {
  document.getElementById("map-layer-label").textContent = t("mapLayer.current", { layer: t("mapLayer." + state.mapLayer) });
  document.querySelector("#map-menu summary").classList.toggle("active", state.mapLayer !== "all");
  document.querySelectorAll("[data-map-layer]").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.mapLayer === state.mapLayer);
    btn.setAttribute("aria-pressed", btn.dataset.mapLayer === state.mapLayer);
  });
}

function setMapLayer(layer) {
  state.mapLayer = layer;
  applyMapLayerUi();
  persistMapLayer(layer);
  applyMapFilter();
}

function wireMapLayerMenu() {
  document.querySelectorAll("[data-map-layer]").forEach((btn) => btn.addEventListener("click", () => {
    closePanel();
    setMapLayer(btn.dataset.mapLayer);
    loadSplitTodo();
  }));
}

// Een quay van een vlak volgt haar StopPlace.
function inSplitTodo(props) {
  return !!state.splitTodo && state.splitTodo.has(props.isQuay ? props.parentId : props.id);
}

// De StopPlaces die niet volledig door een curator in plaats en kale naam zijn gesplitst, ook de automatisch gesplitste. De server bewaart de lijst een uur; de
// eerste keer rekent hij ~20 s, tot dan staat alles op de kaart. Lukt het niet, dan terug naar alle haltes, met de fout.
async function loadSplitTodo() {
  if (state.mapLayer !== "split" || !state.me.curator) return;
  const doneLoading = state.splitTodo ? () => {} : showMapLoading(loadStopsGeneration, false);
  try {
    const [overview] = await Promise.all([apiFetch("/api/review/locality-names"), state.mapReady]);
    state.splitTodo = new Set(overview.todo);
    renderStops();
  } catch (e) {
    if (!state.splitTodo && state.mapLayer === "split") setMapLayer("all");
    showError(e);
  } finally {
    doneLoading();
  }
}

// Eén halte opnieuw rekenen (~0,6 s): klaar = van de kaartlaag af.
function refreshSplitTodo(id) {
  if (state.mapLayer !== "split" || !state.me.curator || !state.splitTodo) return;
  guarded(async () => {
    const { stopId, todo } = await apiFetch("/api/review/locality-names/stop/" + id);
    if (state.splitTodo.has(stopId) === todo) return;
    if (todo) state.splitTodo.add(stopId); else state.splitTodo.delete(stopId);
    // Enkel de stippen en het vlak van deze halte bijwerken, zoals refreshAfterEdit.
    const diff = { stops: { remove: [], add: [] }, areas: { remove: [], add: [] } };
    for (const p of state.stopsById.values()) {
      if ((p.isQuay ? p.parentId : p.id) !== stopId) continue;
      const d = diff[p.ring ? "areas" : "stops"];
      d.remove.push(p.id);
      d.add.push(mapFeature(p));
    }
    for (const source of ["stops", "areas"]) if (diff[source].add.length) state.map.getSource(source).updateData(diff[source]);
  });
}

// --- Menu "Weergave" (bovenbalk, voor iedereen): uitgeschakelde haltes en haltes zonder modus ---
// disabled_at houdt de import-repo bij (incl. groepscascade); de kaart leest het enkel.

function applyViewToggleUi() {
  document.getElementById("show-disabled-label").textContent =
    t(state.showDisabled ? "toolbar.hideDisabled" : "toolbar.showDisabled");
  document.getElementById("hide-modeless-label").textContent =
    t(state.hideModeless ? "toolbar.showModeless" : "toolbar.hideModeless");
}

function wireViewMenu() {
  const toggles = [
    ["btn-show-disabled", "showDisabled", "showDisabled", "chb-map-show-disabled"],
    ["btn-hide-modeless", "hideModeless", "hideModeless", "chb-map-hide-modeless"],
  ];
  for (const [btnId, key, param, storageKey] of toggles) {
    const fallback = state[key]; // de standaard uit state
    state[key] = initialFlag(param, storageKey, fallback);
    document.getElementById(btnId).addEventListener("click", () => {
      state[key] = !state[key];
      applyViewToggleUi();
      persistFlag(param, storageKey, state[key], fallback);
      applyMapFilter();
    });
  }
  // Menu's in de bovenbalk: dicht bij een klik ernaast en met Escape. "Weergave" blijft open bij een
  // klik op een toggle (meerdere na elkaar); het taalmenu sluit zelf bij een keuze (wireLangSwitch).
  const menus = document.querySelectorAll("#auth-area .toolbar-menu");
  document.addEventListener("click", (event) => {
    for (const menu of menus) if (!menu.contains(event.target)) menu.open = false;
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") for (const menu of menus) menu.open = false;
  });
}

async function openReportDialog() {
  showDialog(`
    <h2>${escapeHtml(t("toolbar.report"))}</h2>
    <p id="report-stats" class="hint-text">${escapeHtml(t("common.loading"))}</p>
    <div id="report-mismatches" hidden>
      <p class="error-text" id="report-mismatches-text"></p>
      <ul id="report-mismatch-list"></ul>
    </div>
    <input type="search" id="report-search" placeholder="${escapeHtml(t("report.filterPlaceholder"))}">
    <ul id="report-list"></ul>
    <button type="button" class="secondary" id="report-load-more" hidden>${escapeHtml(t("report.loadMore"))}</button>
    <div class="dialog-actions">
      <button type="button" class="secondary" id="report-close">${escapeHtml(t("common.close"))}</button>
    </div>
  `);
  document.getElementById("report-close").addEventListener("click", closeDialog);

  const paging = { query: "", offset: 0, limit: 50 };
  let debounceHandle = null;
  let generation = 0;

  async function loadStats() {
    const stats = await apiFetch("/api/review/stats");
    const done = stats.grouped + stats.standaloneOk;
    const pct = stats.totalQuays ? Math.round((done / stats.totalQuays) * 100) : 100;
    document.getElementById("report-stats").textContent =
      t("report.stats", { reviewed: done, total: stats.totalQuays, pct, grouped: stats.grouped, standalone: stats.standaloneOk,
        remaining: stats.unreviewedStopPlaces });
    if (stats.reviewMismatches.length) {
      document.getElementById("report-mismatches").hidden = false;
      document.getElementById("report-mismatches-text").textContent = t("report.mismatches", { n: stats.reviewMismatches.length });
      const list = document.getElementById("report-mismatch-list");
      for (const m of stats.reviewMismatches) {
        const li = document.createElement("li");
        li.className = "report-item";
        li.textContent = t("report.mismatchRow", { name: m.name, id: m.stopId, quay: m.quayId,
          stopDate: formatTimestamp(m.stopReviewedAt) || "–", quayDate: formatTimestamp(m.quayReviewedAt) || "–" });
        li.addEventListener("click", () => {
          closeDialog();
          selectStop(m.stopId);
        });
        list.appendChild(li);
      }
    }
    // Blinde vlek dichten: de database kan geweigerde acties niet zelf tellen (transactie rolt terug).
    const rejections = await apiFetch("/api/review/rejections");
    const list = Object.entries(rejections).map(([code, n]) => code + ": " + n).join(", ") || t("common.none");
    document.getElementById("report-stats").textContent += " " + t("report.rejections", { list });
  }

  async function loadPage(reset) {
    if (reset) paging.offset = 0;
    document.getElementById("report-load-more").hidden = true; // geen 'meer' bovenop een lopende reset
    const mine = ++generation;
    const results = await apiFetch(
      "/api/review/unreviewed?q=" + encodeURIComponent(paging.query) + "&limit=" + paging.limit + "&offset=" + paging.offset);
    const list = document.getElementById("report-list");
    if (mine !== generation || !list) return;
    if (reset) list.innerHTML = "";
    for (const stop of results) {
      const li = document.createElement("li");
      li.className = "report-item";
      li.innerHTML = escapeHtml(stop.path) + (stop.autoGroup ? " " + autoGroupBadge() : "");
      li.addEventListener("click", () => {
        closeDialog();
        selectStop(stop.id);
      });
      list.appendChild(li);
    }
    paging.offset += results.length;
    document.getElementById("report-load-more").hidden = results.length < paging.limit;
  }

  document.getElementById("report-search").addEventListener("input", (event) => {
    clearTimeout(debounceHandle);
    paging.query = event.target.value.trim();
    debounceHandle = setTimeout(() => loadPage(true), 250);
  });
  document.getElementById("report-load-more").addEventListener("click", () => loadPage(false));

  await loadStats();
  await loadPage(true);
}

// --- Rapport: gelijknamige haltes waarvan sommige al nagekeken zijn --------
// Een naam die zowel een nagekeken als een niet-nagekeken StopPlace draagt: de niet-nagekeken
// exemplaren zijn mogelijk over het hoofd gezien doordat een curator de naam al bij een
// gelijknamige halte zag afvinken.

async function openDuplicateNamesDialog() {
  showDialog(`
    <h2>${escapeHtml(t("toolbar.duplicateNames"))}</h2>
    <p class="hint-text">${escapeHtml(t("duplicateNames.hint"))}</p>
    <input type="search" id="dup-search" placeholder="${escapeHtml(t("report.filterPlaceholder"))}">
    <ul id="dup-list"></ul>
    <button type="button" class="secondary" id="dup-load-more" hidden>${escapeHtml(t("report.loadMore"))}</button>
    <div class="dialog-actions">
      <button type="button" class="secondary" id="dup-close">${escapeHtml(t("common.close"))}</button>
    </div>
  `);
  document.getElementById("dup-close").addEventListener("click", closeDialog);

  const paging = { query: "", offset: 0, limit: 20 };
  let debounceHandle = null;
  let generation = 0;

  async function loadPage(reset) {
    if (reset) paging.offset = 0;
    document.getElementById("dup-load-more").hidden = true; // geen 'meer' bovenop een lopende reset
    const mine = ++generation;
    const groups = await apiFetch(
      "/api/review/duplicate-names?q=" + encodeURIComponent(paging.query) + "&limit=" + paging.limit + "&offset=" + paging.offset);
    const list = document.getElementById("dup-list");
    if (mine !== generation || !list) return;
    if (reset) list.innerHTML = "";
    for (const group of groups) {
      const groupLi = document.createElement("li");
      groupLi.className = "report-group";
      const heading = document.createElement("div");
      heading.className = "report-group-heading";
      heading.textContent = t("duplicateNames.group", { name: group.name, reviewed: group.reviewedCount });
      groupLi.appendChild(heading);
      const sub = document.createElement("ul");
      for (const stop of group.unreviewed) {
        const li = document.createElement("li");
        li.className = "report-item";
        li.textContent = stop.path;
        li.addEventListener("click", () => {
          closeDialog();
          selectStop(stop.id);
        });
        sub.appendChild(li);
      }
      groupLi.appendChild(sub);
      list.appendChild(groupLi);
    }
    paging.offset += groups.length;
    document.getElementById("dup-load-more").hidden = groups.length < paging.limit;
  }

  document.getElementById("dup-search").addEventListener("input", (event) => {
    clearTimeout(debounceHandle);
    paging.query = event.target.value.trim();
    debounceHandle = setTimeout(() => loadPage(true), 250);
  });
  document.getElementById("dup-load-more").addEventListener("click", () => loadPage(false));

  await loadPage(true);
}

// --- Rapport: naamproblemen (issue #3) ----------------------------------------
// Bron van waarheid zijn chb.quay_names/chb.stop_names (ndov V132/V137): de reden komt uit de
// database, hier wordt niets herberekend. Groepsredenen eerst, info-categorieën achteraan.

const NAME_ISSUE_REASONS = ["disagree", "region_mixed", "general_region_unknown", "general_no_language",
  "general_no_region_language", "general_main_mode_child", "region_unknown", "no_region_language", "bare_code", "no_language", "bru_single", "dg_no_de"];

async function openNameIssuesDialog() {
  showDialog(`
    <h2>${escapeHtml(t("toolbar.nameIssues"))} ${helpLink("names")}</h2>
    <p class="hint-text">${escapeHtml(t("nameIssues.hint"))}</p>
    <div id="names-filters">
      <select id="names-reason">${NAME_ISSUE_REASONS.map((r) =>
        `<option value="${r}">${escapeHtml(t("nameIssues.reason." + r))}</option>`).join("")}</select>
      <select id="names-feed"><option value="">${escapeHtml(t("nameIssues.allFeeds"))}</option></select>
    </div>
    <ul id="names-list"></ul>
    <button type="button" class="secondary" id="names-load-more" hidden>${escapeHtml(t("report.loadMore"))}</button>
    <div class="dialog-actions">
      <button type="button" class="secondary" id="names-close">${escapeHtml(t("common.close"))}</button>
    </div>
  `);
  document.getElementById("names-close").addEventListener("click", closeDialog);

  const paging = { offset: 0, limit: 50 };
  let generation = 0;

  async function loadPage(reset) {
    const list = document.getElementById("names-list");
    const more = document.getElementById("names-load-more");
    if (reset) {
      paging.offset = 0;
      list.innerHTML = `<li class="report-item">${escapeHtml(t("common.loading"))}</li>`;
    }
    more.hidden = true;
    // Een trage pagina (views lezen volledig) mag een nieuwere filterkeuze niet overschrijven.
    const mine = ++generation;
    const reason = document.getElementById("names-reason").value;
    const feed = document.getElementById("names-feed").value;
    const rows = await apiFetch("/api/review/name-issues?reason=" + encodeURIComponent(reason) +
      "&feed=" + encodeURIComponent(feed) + "&limit=" + paging.limit + "&offset=" + paging.offset);
    if (mine !== generation || !document.getElementById("names-list")) {
      return;
    }
    if (reset) {
      list.innerHTML = rows.length ? "" : `<li class="report-item">${escapeHtml(t("nameIssues.none"))}</li>`;
    }
    for (const row of rows) {
      const li = document.createElement("li");
      li.className = "report-item";
      const head = [row.name, row.municipality, row.feeds.join(", ")].filter(Boolean).join(" — ");
      const sub = [row.names,
        t("nameIssues.default", { name: row.defaultName + (row.defaultLang ? " (" + row.defaultLang + ")" : "") }),
        row.disagreeLangs.length ? t("nameIssues.disagree", { langs: row.disagreeLangs.join(", ") }) : null,
        row.mainModeLangs.length ? t("nameIssues.mainMode", { langs: row.mainModeLangs.join(", ") }) : null,
        row.reason].filter(Boolean).join(" · ");
      li.innerHTML = escapeHtml(head) +
        (row.isQuay ? ` <span class="badge badge-physical">${escapeHtml(t("panel.quayBadge"))}</span>` : "") +
        `<div class="report-item-sub">${escapeHtml(sub)}</div>`;
      li.addEventListener("click", () => {
        closeDialog();
        selectStop(row.id);
      });
      list.appendChild(li);
    }
    paging.offset += rows.length;
    more.hidden = rows.length < paging.limit;
  }

  document.getElementById("names-reason").addEventListener("change", () => loadPage(true));
  document.getElementById("names-feed").addEventListener("change", () => loadPage(true));
  document.getElementById("names-load-more").addEventListener("click", () => loadPage(false));

  apiFetch("/api/review/feeds").then((feeds) => {
    const select = document.getElementById("names-feed");
    for (const feed of feeds) {
      select.add(new Option(feed, feed));
    }
  }).catch(() => {});
  await loadPage(true);
}

// --- Rapport: TEC-plaatsen (issue #1) ------------------------------------------
// TEC-quays waarvoor chb.tec_city_candidates() (ndov V115) geen plaats vond. Opslaan zet het
// quay-attribuut 'city' via de gewone attribuutroute; daarna valt de quay uit de lijst (stored_city).

const TEC_CITY_REASONS = ["shorter_prefix", "caps_only", "rare_prefix", "no_caps_prefix", "other"];

async function openTecCitiesDialog() {
  showDialog(`
    <h2>${escapeHtml(t("toolbar.tecCities"))}</h2>
    <p class="hint-text">${escapeHtml(t("tecCities.hint"))}</p>
    <div id="names-filters">
      <select id="tec-reason"><option value="">${escapeHtml(t("tecCities.allReasons"))}</option>${TEC_CITY_REASONS.map((r) =>
        `<option value="${r}">${escapeHtml(t("tecCities.reason." + r))}</option>`).join("")}</select>
      <span id="tec-count" class="hint-text"></span>
    </div>
    <ul id="names-list"><li class="report-item">${escapeHtml(t("common.loading"))}</li></ul>
    <div class="dialog-actions">
      <button type="button" class="secondary" id="tec-close">${escapeHtml(t("common.close"))}</button>
    </div>
  `);
  document.getElementById("tec-close").addEventListener("click", closeDialog);
  const rows = await apiFetch("/api/review/tec-cities");
  const reasonSelect = document.getElementById("tec-reason");
  if (!reasonSelect) {
    return;
  }

  function render() {
    const list = document.getElementById("names-list");
    const shown = rows.filter((row) => !reasonSelect.value || row.reason === reasonSelect.value);
    document.getElementById("tec-count").textContent = t("tecCities.count", { n: shown.length });
    list.innerHTML = shown.length ? "" : `<li class="report-item">${escapeHtml(t("tecCities.none"))}</li>`;
    for (const row of shown) {
      const li = document.createElement("li");
      li.className = "report-item tec-city-row";
      const sub = [t("tecCities.reason." + row.reason),
        row.municipality ? t("tecCities.municipality", { name: row.municipality }) : null].filter(Boolean).join(" · ");
      li.innerHTML = `<div class="tec-city-name">${escapeHtml(row.name)}<div class="report-item-sub">${escapeHtml(sub)}</div></div>
        <form class="tec-city-form"><input name="city" required value="${escapeHtml(row.suggestion || "")}">
        <button type="submit">${escapeHtml(t("common.save"))}</button></form>
        <div class="error-text"></div>`;
      li.querySelector(".tec-city-name").addEventListener("click", () => {
        closeDialog();
        selectStop(row.quayId);
      });
      li.querySelector("form").addEventListener("submit", async (event) => {
        event.preventDefault();
        const errorEl = li.querySelector(".error-text");
        errorEl.textContent = "";
        try {
          await apiFetch("/api/stops/" + row.quayId + "/attributes/city", {
            method: "PUT",
            body: JSON.stringify({ value: event.target.elements.city.value.trim() }),
          });
          rows.splice(rows.indexOf(row), 1);
          render();
        } catch (e) {
          showActionError(errorEl, e);
        }
      });
      list.appendChild(li);
    }
  }

  reasonSelect.addEventListener("change", render);
  render();
}

// Werklijst met filter en "meer laden": rijen uit url (?q=&limit=&offset=), elke rij met een total; klik opent de quay.
// filters: optioneel [[waarde, label], ...], als &kind= meegestuurd.
async function openPagedReport({ title, hint, url, none, count, sub, filters }) {
  showDialog(`
    <h2>${escapeHtml(title)}</h2>
    <p class="hint-text">${escapeHtml(hint)}</p>
    ${filters ? `<select id="paged-kind">${filters.map(([v, label]) => `<option value="${v}">${escapeHtml(label)}</option>`).join("")}</select>` : ""}
    <p class="hint-text" id="paged-count">${escapeHtml(t("common.loading"))}</p>
    <input type="search" id="paged-search" placeholder="${escapeHtml(t("report.filterPlaceholder"))}">
    <ul id="paged-list"></ul>
    <button type="button" class="secondary" id="paged-more" hidden>${escapeHtml(t("report.loadMore"))}</button>
    <div class="dialog-actions">
      <button type="button" class="secondary" id="paged-close">${escapeHtml(t("common.close"))}</button>
    </div>
  `);
  document.getElementById("paged-close").addEventListener("click", closeDialog);
  const paging = { query: "", offset: 0, limit: 50 };
  let debounceHandle = null;
  let generation = 0;

  async function loadPage(reset) {
    if (reset) paging.offset = 0;
    document.getElementById("paged-more").hidden = true;
    const mine = ++generation;
    const kind = document.getElementById("paged-kind")?.value;
    const rows = await apiFetch(url + "?q=" + encodeURIComponent(paging.query) + "&limit=" + paging.limit + "&offset=" + paging.offset
      + (kind ? "&kind=" + kind : ""));
    const list = document.getElementById("paged-list");
    if (mine !== generation || !list) return;
    if (reset) {
      list.innerHTML = rows.length ? "" : `<li class="report-item">${escapeHtml(none)}</li>`;
      document.getElementById("paged-count").textContent = count(rows.length ? rows[0].total : 0);
    }
    for (const row of rows) {
      const li = document.createElement("li");
      li.className = "report-item";
      const line = sub(row);
      li.innerHTML = escapeHtml(row.path) + (line ? `<div class="report-item-sub">${escapeHtml(line)}</div>` : "");
      li.addEventListener("click", () => {
        closeDialog();
        selectStop(row.id);
      });
      list.appendChild(li);
    }
    paging.offset += rows.length;
    document.getElementById("paged-more").hidden = rows.length < paging.limit;
  }

  document.getElementById("paged-search").addEventListener("input", (event) => {
    clearTimeout(debounceHandle);
    paging.query = event.target.value.trim();
    debounceHandle = setTimeout(() => loadPage(true), 250);
  });
  document.getElementById("paged-more").addEventListener("click", () => loadPage(false));
  document.getElementById("paged-kind")?.addEventListener("change", () => guarded(() => loadPage(true)));
  await loadPage(true);
}

// Quays zonder bevestigde Street View (attribuut streetview). Een verplaatsing door de import (ndov V217) zet ze terug.
function openStreetViewReportDialog() {
  return openPagedReport({
    title: t("toolbar.streetView"), hint: t("streetViewReport.hint"), url: "/api/review/streetview",
    none: t("streetViewReport.none"), count: (n) => t("streetViewReport.count", { n }),
    sub: (row) => [row.transportMode, row.publicCode].filter(Boolean).join(" · "),
  });
}

// Quays waarvan de door een curator bevestigde Street View de locatie verdacht maakt (camera ver weg, kijkrichting ernaast).
function openLocationSuspectsDialog() {
  return openPagedReport({
    title: t("toolbar.locationSuspects"), hint: t("locationSuspects.hint"), url: "/api/review/location-suspects",
    none: t("locationSuspects.none"), count: (n) => t("locationSuspects.count", { n }),
    sub: (row) => t("locationSuspects.reason." + row.reason, { m: row.meters }),
  });
}

// Quays zonder bevestigde Street View waarvan de bronlocaties onderling ver uiteenliggen: een vraag, geen conclusie.
function openSourceSpreadDialog() {
  return openPagedReport({
    title: t("toolbar.sourceSpread"), hint: t("sourceSpread.hint"), url: "/api/review/source-spread",
    none: t("locationSuspects.none"), count: (n) => t("locationSuspects.count", { n }),
    sub: (row) => t("locationSuspects.reason.sources", { m: row.meters }),
  });
}

// Plaats-werklijsten (ndov V220, #227), alles uit geocoding.quay_locality_effective.
const LOCALITY_ISSUE_KINDS = ["no_match", "neighbour_match", "bracket", "problem", "split"];
function openLocalityIssuesDialog() {
  return openPagedReport({
    title: t("toolbar.localityIssues"), hint: t("localityIssues.hint"), url: "/api/review/locality-issues",
    filters: LOCALITY_ISSUE_KINDS.map((k) => [k, t("localityIssues.kind." + k)]),
    none: t("localityIssues.none"), count: (n) => t("localityIssues.count", { n }),
    sub: (row) => [row.locality, row.reason].filter(Boolean).join(" · "),
  });
}

// Polygoon van een plaats op de kaart (gestippeld); de quays erin zijn de stippen die er al staan.
function showPlaceOutline(place) {
  const data = { type: "Feature", geometry: JSON.parse(place.geojson), properties: {} };
  const source = state.map.getSource("place-outline");
  if (source) {
    source.setData(data);
  } else {
    state.map.addSource("place-outline", { type: "geojson", data });
    state.map.addLayer({ id: "place-outline", type: "line", source: "place-outline",
      paint: { "line-color": "#d4541c", "line-width": 3.5, "line-opacity": 0.9, "line-dasharray": [2, 1.2] } });
  }
  // ST_SimplifyPreserveTopology kan van een MultiPolygon een Polygon maken: diepte volgens het type.
  const points = data.geometry.coordinates.flat(data.geometry.type === "MultiPolygon" ? 2 : 1);
  state.map.fitBounds(ringBounds(points), { padding: 60 });
}

// Plaatsnamen cureren (ndov V221): alleen via geocoding.set_place_name / delete_place_name (PUT/DELETE
// /api/places/{code}/names/{lang}); weigert de database, dan staat haar melding in het venster.
// onBack: terug naar de werklijst waaruit het venster kwam. Na opslaan herlaadt het venster (place_label is live).
async function openPlaceDialog(code, onBack = null) {
  const place = await apiFetch("/api/review/places/" + encodeURIComponent(code));
  const byLang = Object.fromEntries(place.names.map((n) => [n.lang, n]));
  // De officiële talen eerst, dan de rest: Kraainem is officieel alleen nl, maar TEC schrijft "CRAINHEM ..." (ndov #227).
  const langs = [...new Set([...place.languages, "nl", "fr", "de"])];
  const statbel = [...new Set([place.statbelNameNl, place.statbelNameFr])].join(" / ") || "-";
  const row = (l) => {
    const n = byLang[l];
    const meta = n ? [t("place.source", { source: n.source }),
      n.curatedBy ? t("place.curatedBy", { by: n.curatedBy, date: formatTimestamp(n.curatedAt) }) : null,
      n.replacedName ? t("place.replaced", { name: n.replacedName, source: n.replacedSource }) : null].filter(Boolean).join(" · ") : null;
    return `<dt>${l}</dt><dd>
      <form class="inline-form name-form place-name-form" data-lang="${l}">
        <input name="value" value="${escapeHtml(n?.name ?? "")}">${saveIconButton()}
        ${n?.source === "curated" ? resetIconButton(n.replacedName ? t("place.resetToOriginal") : t("place.delete"), "place-name-reset") : ""}
      </form>
      ${meta ? `<div class="hint-text">${escapeHtml(meta)}</div>`
        : place.languages.includes(l) ? `<div class="error-text">${escapeHtml(t("place.missing"))}</div>` : ""}
      ${place.languages.includes(l) ? "" : `<div class="hint-text">${escapeHtml(t("place.extraLang"))}</div>`}</dd>`;
  };
  showDialog(`
    <h2>${localityHtml(place.label)}</h2>
    <p class="hint-text">${escapeHtml(t("place.meta", { code: place.code, statbel, parent: place.parentLabel ?? "-" }))}</p>
    <dl class="place-names">${langs.map(row).join("")}</dl>
    <p class="error-text" id="place-error"></p>
    <h3>${escapeHtml(t("place.quays", { n: place.quayCount }))}</h3>
    <ul id="names-list">${place.sampleQuays.map((q) => `<li class="report-item" data-id="${q.id}">${escapeHtml(q.name)}</li>`).join("")}</ul>
    <div class="dialog-actions">
      ${onBack ? `<button type="button" class="secondary" id="place-back">${escapeHtml(t("place.back"))}</button>` : ""}
      <button type="button" class="secondary" id="place-map">${escapeHtml(t("place.showOnMap"))}</button>
      <button type="button" class="secondary" id="place-close">${escapeHtml(t("common.close"))}</button>
    </div>
  `);
  document.getElementById("place-close").addEventListener("click", closeDialog);
  document.getElementById("place-back")?.addEventListener("click", () => guarded(onBack));
  document.getElementById("place-map").addEventListener("click", () => {
    closeDialog();
    showPlaceOutline(place);
  });
  document.querySelectorAll("#names-list .report-item").forEach((li) => li.addEventListener("click", () => {
    closeDialog();
    showPlaceOutline(place);
    selectStop(Number(li.dataset.id));
  }));
  const write = async (lang, init) => {
    const errorEl = document.getElementById("place-error");
    errorEl.textContent = "";
    try {
      await apiFetch("/api/places/" + encodeURIComponent(code) + "/names/" + lang, init);
      await openPlaceDialog(code, onBack);
      if ([state.lastDetail?.localityInfo?.quay?.code, state.lastDetail?.localityInfo?.quay?.publishedCode].includes(code)) await selectStop(state.lastDetail.id);
    } catch (e) {
      showActionError(errorEl, e);
    }
  };
  // Lege naam bewust doorsturen: de database weigert die met een melding, de viewer vult niets in.
  document.querySelectorAll(".place-name-form").forEach((form) => {
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      write(form.dataset.lang, { method: "PUT", body: JSON.stringify({ value: form.elements.value.value }) });
    });
    form.querySelector(".place-name-reset")?.addEventListener("click", () => write(form.dataset.lang, { method: "DELETE" }));
  });
}

// "Plaats, Halte" in GTFS (ndov V269, #227): per gemeente hoeveel haltes klaar zijn, en per halte de nieuwe naam of wat
// er nog moet. Het overzicht komt uit de cache van de server (tot een uur oud), een gemeente is altijd vers en
// werkt haar eigen rij in het overzicht bij. De gekozen gemeente blijft staan als men na een halte terugkomt.
const localityNamesView = { search: "", todoOnly: true, municipality: null };
let localityNamesOverview = null;
async function openLocalityNamesDialog() {
  showDialog(`
    <h2>${escapeHtml(t("toolbar.localityNames"))}</h2>
    <p class="hint-text">${escapeHtml(t("localityNames.hint"))}</p>
    <div id="names-filters">
      <button type="button" class="secondary" id="ln-back" hidden>${escapeHtml(t("localityNames.back"))}</button>
      <label><input type="checkbox" id="ln-todo"${localityNamesView.todoOnly ? " checked" : ""}> ${escapeHtml(t("localityNames.todoOnly"))}</label>
      <span id="ln-count" class="hint-text"></span>
    </div>
    <input type="search" id="ln-search" placeholder="${escapeHtml(t("report.filterPlaceholder"))}">
    <div id="ln-links"></div>
    <ul id="names-list"></ul>
    <div class="dialog-actions">
      <button type="button" class="secondary" id="ln-close">${escapeHtml(t("common.close"))}</button>
    </div>
  `);
  const list = document.getElementById("names-list");
  const count = document.getElementById("ln-count");
  const search = document.getElementById("ln-search");
  const links = document.getElementById("ln-links");
  let stops = [];
  let stopSearch = "";
  let generation = 0;   // een antwoord dat na een andere keuze binnenkomt, telt niet meer
  const matches = (f, ...texts) => !f || texts.filter(Boolean).join(" ").toLowerCase().includes(f.toLowerCase());

  function item(html, onClick) {
    const li = document.createElement("li");
    li.className = "report-item";
    li.innerHTML = html;
    li.addEventListener("click", onClick);
    list.appendChild(li);
  }

  function render() {
    const m = localityNamesView.municipality;
    document.getElementById("ln-back").hidden = !m;
    search.value = m ? stopSearch : localityNamesView.search;
    list.innerHTML = "";
    links.innerHTML = "";
    if (m) {
      const shown = stops.filter((s) => !(localityNamesView.todoOnly && s.done) && matches(stopSearch, s.name, s.newName));
      count.textContent = `${m.label}: ${t("localityNames.progress", { done: m.done, stops: m.stops })}`;
      const link = (reason, label, open) => {
        if (!stops.some((s) => s.reasons.includes(reason))) return;
        const button = document.createElement("button");
        button.type = "button";
        button.className = "secondary";
        button.textContent = label;
        button.addEventListener("click", () => guarded(open));
        links.appendChild(button);
      };
      link("prefix_unknown", t("toolbar.localityPrefixes"), () => {
        Object.assign(prefixView, { search: m.label, operator: "", decisions: false });
        return openLocalityPrefixDialog();
      });
      link("no_official_name", t("toolbar.missingPlaceNames"), () => {
        missingNamesFilter = m.label.split(" / ")[0];
        return openMissingPlaceNamesDialog();
      });
      for (const s of shown) {
        item(`<strong>${escapeHtml(s.name)}</strong>${s.newName ? ` → ${escapeHtml(s.newName)}` : ""}
          <span class="hint-text">· ${escapeHtml(s.operators.join(", "))}</span>
          <div class="report-item-sub">${s.reasons.map((r) => escapeHtml(t("localityNames.reason." + r))).join(" · ")}
            ${s.quayIds.length ? `(${s.quayIds.join(", ")})` : ""}</div>`, () => { closeDialog(); guarded(() => selectStop(s.stopId)); });
      }
      if (!shown.length) list.innerHTML = `<li class="report-item">${escapeHtml(t(stopSearch ? "localityNames.none" : "localityNames.allDone"))}</li>`;
      return;
    }
    const all = localityNamesOverview.municipalities;
    const shown = all.filter((r) => !(localityNamesView.todoOnly && r.done === r.stops) && matches(localityNamesView.search, r.label, r.code));
    count.textContent = t("localityNames.total", { complete: all.filter((r) => r.done === r.stops).length, n: all.length,
      at: formatTimestamp(localityNamesOverview.at) });
    for (const r of shown) {
      item(`<strong>${escapeHtml(r.label)}</strong> <span class="hint-text">${escapeHtml(r.code)}</span>
        <span class="badge loc-reason ${r.done === r.stops ? "loc-ok" : "loc-muted"}">${escapeHtml(t("localityNames.progress", { done: r.done, stops: r.stops }))}</span>`,
        () => guarded(() => openMunicipality(r)));
    }
    if (!shown.length) list.innerHTML = `<li class="report-item">${escapeHtml(t("localityNames.none"))}</li>`;
  }

  function loading(text) {
    list.innerHTML = "";
    links.innerHTML = "";
    count.textContent = text;
  }

  async function openMunicipality(m) {
    const mine = ++generation;
    loading(t("common.loading"));
    const fresh = await apiFetch("/api/review/locality-names/" + encodeURIComponent(m.code));
    if (mine !== generation || !list.isConnected) return;
    stops = fresh;
    stopSearch = "";
    m.stops = stops.length;
    m.done = stops.filter((s) => s.done).length;
    localityNamesView.municipality = m;
    render();
  }

  async function openOverview() {
    const mine = ++generation;
    localityNamesView.municipality = null;
    document.getElementById("ln-back").hidden = true;
    if (!localityNamesOverview || Date.now() - localityNamesOverview.loaded > 3600e3) {
      loading(t("localityNames.loadingOverview"));
      const fresh = await apiFetch("/api/review/locality-names");
      localityNamesOverview = { ...fresh, loaded: Date.now() };
      if (mine !== generation || !list.isConnected) return;
    }
    render();
  }

  document.getElementById("ln-close").addEventListener("click", closeDialog);
  document.getElementById("ln-back").addEventListener("click", () => guarded(openOverview));
  document.getElementById("ln-todo").addEventListener("change", (event) => {
    localityNamesView.todoOnly = event.target.checked;
    if (localityNamesView.municipality || localityNamesOverview) render();
  });
  search.addEventListener("input", () => {
    if (localityNamesView.municipality) stopSearch = search.value.trim(); else localityNamesView.search = search.value.trim();
    if (localityNamesView.municipality || localityNamesOverview) render();
  });
  await (localityNamesView.municipality ? openMunicipality(localityNamesView.municipality) : openOverview());
}

// geocoding.topographic_place_missing_name: deelgemeenten zonder officiële naam (176 op 2026-12-04); invullen per taal.
let missingNamesFilter = "";
async function openMissingPlaceNamesDialog() {
  showDialog(`
    <h2>${escapeHtml(t("toolbar.missingPlaceNames"))}</h2>
    <p class="hint-text">${escapeHtml(t("missingPlaceNames.hint"))}</p>
    <p class="hint-text" id="missing-count">${escapeHtml(t("common.loading"))}</p>
    <input type="search" id="missing-search" placeholder="${escapeHtml(t("report.filterPlaceholder"))}" value="${escapeHtml(missingNamesFilter)}">
    <ul id="names-list"></ul>
    <div class="dialog-actions">
      <button type="button" class="secondary" id="missing-close">${escapeHtml(t("common.close"))}</button>
    </div>
  `);
  document.getElementById("missing-close").addEventListener("click", closeDialog);
  const rows = await apiFetch("/api/review/places-missing-name");
  const list = document.getElementById("names-list");
  if (!list) return;

  function render() {
    const f = missingNamesFilter.toLowerCase();
    const shown = rows.filter((r) => !f || [r.code, r.statbelName, r.parentName].join(" ").toLowerCase().includes(f));
    document.getElementById("missing-count").textContent = t("missingPlaceNames.count", { n: shown.length, total: rows.length });
    list.innerHTML = shown.length ? "" : `<li class="report-item">${escapeHtml(t("missingPlaceNames.none"))}</li>`;
    for (const row of shown) {
      const li = document.createElement("li");
      li.className = "report-item missing-place";
      li.innerHTML = `<strong>${escapeHtml(row.statbelName)}</strong> (${escapeHtml(row.parentName)}) <span class="hint-text">${escapeHtml(row.code)}
          · ${escapeHtml(t("place.quays", { n: row.quayCount }))}</span>
        <form class="missing-place-form">
          ${row.langs.map((l) => `<label>${l} <input name="${l}" placeholder="${escapeHtml(t("missingPlaceNames.placeholder"))}"></label>`).join("")}
          ${saveIconButton()}
          <button type="button" class="secondary missing-open">${escapeHtml(t("missingPlaceNames.open"))}</button>
          <button type="button" class="secondary missing-map">${escapeHtml(t("place.showOnMap"))}</button>
        </form>
        <span class="error-text"></span>`;
      const errorEl = li.querySelector(".error-text");
      li.querySelector(".missing-open").addEventListener("click", () => guarded(() => openPlaceDialog(row.code, openMissingPlaceNamesDialog)));
      li.querySelector(".missing-map").addEventListener("click", () => guarded(async () => {
        const place = await apiFetch("/api/review/places/" + encodeURIComponent(row.code));
        closeDialog();
        showPlaceOutline(place);
      }));
      li.querySelector("form").addEventListener("submit", async (event) => {
        event.preventDefault();
        errorEl.textContent = "";
        try {
          // Alleen ingevulde talen; een lege laat de rij staan voor die taal.
          for (const l of [...row.langs]) {
            const value = event.target.elements[l].value.trim();
            if (!value) continue;
            await apiFetch("/api/places/" + encodeURIComponent(row.code) + "/names/" + l, { method: "PUT", body: JSON.stringify({ value }) });
            row.langs.splice(row.langs.indexOf(l), 1);
          }
          if (!row.langs.length) rows.splice(rows.indexOf(row), 1);
          render();
        } catch (e) {
          showActionError(errorEl, e);
        }
      });
      list.appendChild(li);
    }
  }

  document.getElementById("missing-search").addEventListener("input", (event) => {
    missingNamesFilter = event.target.value.trim();
    render();
  });
  render();
}

// Quays van een werklijstrij op de kaart: omcirkeld en in beeld (de stippen staan al op de kaart, state.stopsById).
// colors: optioneel een kleur per id (NL CHB-overzicht: per state).
function showQuayMarks(ids, colors = []) {
  const marks = ids.map((id, i) => ({ p: state.stopsById.get(id), color: colors[i] })).filter(({ p }) => p && p.lon != null);
  if (!marks.length) return;
  const points = marks.map(({ p }) => p);
  const data = { type: "FeatureCollection", features: marks.map(({ p, color }) => ({ type: "Feature", properties: { color }, geometry: { type: "Point", coordinates: [p.lon, p.lat] } })) };
  const source = state.map.getSource("quay-marks");
  if (source) {
    source.setData(data);
  } else {
    state.map.addSource("quay-marks", { type: "geojson", data });
    state.map.addLayer({ id: "quay-marks", type: "circle", source: "quay-marks",
      paint: { "circle-radius": 11, "circle-color": "rgba(0,0,0,0)", "circle-stroke-color": ["coalesce", ["get", "color"], "#a84a1f"], "circle-stroke-width": 2.5 } });
  }
  state.map.fitBounds(ringBounds(points.map((p) => [p.lon, p.lat])), { padding: 80, maxZoom: mapZoom(DETAIL_ZOOM) });
}

// Onherkende voorvoegsels (ndov V223, geocoding.locality_prefix_worklist). Accepteren: het voorvoegsel is een plaats
// (weggelaten als prefix_match) en staat voor een bestaande plaats of een nieuw gehucht (ndov V280); verwerpen: het hoort bij de naam (no_prefix). Geldt voor de deelgemeente of de hele
// gemeente. Het rapport laat een beslissing meteen vallen; de reden en kale naam van de quays volgen na de nachtelijke sync.
const prefixView = { operator: "", search: "", decisions: false };
async function openLocalityPrefixDialog() {
  showDialog(`
    <h2>${escapeHtml(t("toolbar.localityPrefixes"))}</h2>
    <p class="hint-text">${escapeHtml(t("prefixes.hint"))}</p>
    <div id="names-filters">
      <select id="prefix-operator"><option value="">${escapeHtml(t("prefixes.allOperators"))}</option><option>De Lijn</option><option>TEC</option></select>
      <button type="button" class="secondary" id="prefix-toggle"></button>
      <span id="prefix-count" class="hint-text">${escapeHtml(t("common.loading"))}</span>
    </div>
    <input type="search" id="prefix-search" placeholder="${escapeHtml(t("report.filterPlaceholder"))}">
    <ul id="names-list"></ul>
    <button type="button" class="secondary" id="prefix-more" hidden>${escapeHtml(t("report.loadMore"))}</button>
    <div class="dialog-actions">
      <button type="button" class="secondary" id="prefix-close">${escapeHtml(t("common.close"))}</button>
    </div>
  `);
  document.getElementById("prefix-close").addEventListener("click", closeDialog);
  const operatorSelect = document.getElementById("prefix-operator");
  const search = document.getElementById("prefix-search");
  operatorSelect.value = prefixView.operator;
  search.value = prefixView.search;
  let rows = [];
  let shown = 100;

  async function load() {
    document.getElementById("prefix-toggle").textContent = t(prefixView.decisions ? "prefixes.showOpen" : "prefixes.showDecisions");
    operatorSelect.hidden = prefixView.decisions;
    const url = prefixView.decisions ? "/api/review/locality-prefix-decisions" : "/api/review/locality-prefixes";
    const fresh = await apiFetch(url);
    if (!document.getElementById("prefix-count")) return;
    rows = fresh;
    render();
  }

  const rowKey = (r) => [r.operator, r.prefix, r.subCode].join("|");
  function filtered() {
    const f = prefixView.search.toLowerCase();
    const match = (r) => !f || [r.prefix, r.subLabel, r.municipalityLabel, r.placeLabel, ...(r.examples || [])].join(" ").toLowerCase().includes(f);
    return rows.filter((r) => match(r) && (prefixView.decisions || !prefixView.operator || r.operator === prefixView.operator));
  }

  // Na een beslissing: de view opnieuw (een beslissing kan ook rijen van de andere vervoerder afdekken), maar alleen
  // verdwenen rijen weghalen. Opnieuw tekenen zou de rijen onder de muis verschuiven, en dan klikt men op een andere rij.
  async function refreshInPlace() {
    const fresh = await apiFetch("/api/review/locality-prefixes");
    const list = document.getElementById("names-list");
    if (!list || prefixView.decisions) return;
    rows = fresh;
    const keep = new Set(fresh.map(rowKey));
    list.querySelectorAll("li[data-key]").forEach((li) => keep.has(li.dataset.key) || li.remove());
    document.getElementById("prefix-count").textContent = t("prefixes.count", { n: filtered().length });
  }

  function render() {
    const list = document.getElementById("names-list");
    const filteredRows = filtered();
    document.getElementById("prefix-count").textContent = t("prefixes.count", { n: filteredRows.length });
    list.innerHTML = filteredRows.length ? "" : `<li class="report-item">${escapeHtml(t("prefixes.none"))}</li>`;
    for (const row of filteredRows.slice(0, shown)) list.appendChild(prefixView.decisions ? decisionItem(row) : candidateItem(row));
    document.getElementById("prefix-more").hidden = filteredRows.length <= shown;
  }

  function candidateItem(row) {
    const li = document.createElement("li");
    li.className = "report-item prefix-row";
    li.dataset.key = rowKey(row);
    li.innerHTML = `<strong>${escapeHtml(row.prefix)}</strong> · ${escapeHtml(row.operator)} · ${localityHtml(row.subLabel)}
        <span class="hint-text">· ${escapeHtml(t("prefixes.quays", { n: row.quays }))}</span>
      <div class="report-item-sub">${escapeHtml(row.examples.join(" · "))}</div>
      <form class="prefix-form">
        <input name="prefix" value="${escapeHtml(row.prefix)}" title="${escapeHtml(t("prefixes.prefixEdit"))}">
        <select name="place">
          <option value="${escapeHtml(row.subCode)}">${escapeHtml(row.subLabel ?? row.subCode)}</option>
          <option value="${escapeHtml(row.municipalityCode)}">${escapeHtml(t("prefixes.wholeMunicipality", { name: row.municipalityLabel ?? row.municipalityCode }))}</option>
        </select>
        <input name="note" placeholder="${escapeHtml(t("prefixes.note"))}">
        <button type="button" data-decision="accept">${escapeHtml(t("prefixes.accept"))}</button>
        <button type="button" class="secondary" data-decision="reject">${escapeHtml(t("prefixes.reject"))}</button>
        <button type="button" class="secondary prefix-map">${escapeHtml(t("place.showOnMap"))}</button>
        <div class="prefix-place" hidden></div>
      </form>
      <span class="error-text"></span>`;
    const form = li.querySelector("form");
    const errorEl = li.querySelector(":scope > .error-text");
    let placeForm = null; // pas na de eerste klik op Accepteer
    li.querySelector(".prefix-map").addEventListener("click", () => {
      closeDialog();
      showQuayMarks(row.quayIds);
    });
    const buttons = form.querySelectorAll("[data-decision]");
    buttons.forEach((button) => button.addEventListener("click", async () => {
      errorEl.textContent = "";
      const accept = button.dataset.decision === "accept";
      buttons.forEach((b) => { b.disabled = true; }); // geen dubbele klik: dat zou twee gehuchten vragen
      try {
        if (accept && !placeForm) {
          placeForm = await openPrefixPlace(form.querySelector(".prefix-place"), row, () => form.elements.prefix.value.trim());
          button.textContent = t("prefixes.save");
          return;
        }
        await apiFetch("/api/locality-prefixes", { method: "POST", body: JSON.stringify({
          prefix: form.elements.prefix.value, placeCode: form.elements.place.value,
          decision: button.dataset.decision, note: form.elements.note.value, ...(accept ? placeForm.value() : {}) }) });
        placeForm?.remove();
        rows.splice(rows.indexOf(row), 1);
        li.remove();
        refreshInPlace().catch(showError);
      } catch (e) {
        showActionError(errorEl, e);
      } finally {
        buttons.forEach((b) => { b.disabled = false; });
      }
    }));
    return li;
  }

  function decisionItem(row) {
    const li = document.createElement("li");
    li.className = "report-item prefix-row";
    li.innerHTML = `<strong>${escapeHtml(row.prefix)}</strong> · ${localityHtml(row.placeLabel)}${row.localityLabel ? ` → ${localityHtml(row.localityLabel)}` : ""}
        <span class="badge loc-reason ${row.decision === "accept" ? "loc-ok" : "loc-muted"}">${escapeHtml(t("prefixes.decision." + row.decision))}</span>
      <div class="report-item-sub">${escapeHtml([row.note, t("place.curatedBy", { by: row.curatedBy, date: formatTimestamp(row.curatedAt) })].filter(Boolean).join(" · "))}</div>
      <button type="button" class="secondary prefix-undo">${escapeHtml(t("prefixes.undo"))}</button>
      <span class="error-text"></span>`;
    li.querySelector(".prefix-undo").addEventListener("click", async () => {
      const errorEl = li.querySelector(".error-text");
      errorEl.textContent = "";
      try {
        await apiFetch("/api/locality-prefixes/" + row.id, { method: "DELETE" });
        rows.splice(rows.indexOf(row), 1);
        render();
      } catch (e) {
        showActionError(errorEl, e);
      }
    });
    return li;
  }

  operatorSelect.addEventListener("change", () => { prefixView.operator = operatorSelect.value; shown = 100; render(); });
  search.addEventListener("input", () => { prefixView.search = search.value.trim(); shown = 100; render(); });
  document.getElementById("prefix-more").addEventListener("click", () => { shown += 100; render(); });
  document.getElementById("prefix-toggle").addEventListener("click", () => guarded(async () => {
    prefixView.decisions = !prefixView.decisions;
    shown = 100;
    document.getElementById("names-list").innerHTML = `<li class="report-item">${escapeHtml(t("common.loading"))}</li>`;
    await load();
  }));
  await load();
}

// "Staat voor plaats": een bestaande plaats bij de quays, of een nieuw gehucht met naam, punt en bron (geocoding.create_hamlet).
// Vult alleen voor wat de curator ziet en kan wijzigen: het voorvoegsel als naam, het midden van de quays als punt.
async function openPrefixPlace(box, row, prefix) {
  const places = await apiFetch("/api/review/locality-prefix-places", { method: "POST", body: JSON.stringify({ quayIds: row.quayIds }) });
  const NEW = "new";
  const same = places.options.find((o) => o.label.replace(/ \([^()]*\)$/, "").toLowerCase() === prefix().toLowerCase());
  const operatorLang = row.operator === "TEC" ? "fr" : "nl";
  const langs = [...new Set([...places.languages, operatorLang])];
  box.innerHTML = `
    <label>${escapeHtml(t("prefixes.standsFor"))}
      <select name="locality">
        <option value="">${escapeHtml(t("prefixes.choosePlace"))}</option>
        <option value="${NEW}">${escapeHtml(t("prefixes.newPlace"))}</option>
        ${places.options.map((o) => `<option value="${escapeHtml(o.code)}"${o === same ? " selected" : ""}>${escapeHtml(o.label)}</option>`).join("")}
      </select></label>
    <fieldset class="prefix-new" hidden>
      ${langs.map((l) => `<label>${escapeHtml(t("prefixes.newName", { lang: l }))} <input name="name-${l}" value="${escapeHtml(prefix())}"></label>`).join("")}
      <label>${escapeHtml(t("prefixes.point"))} <input name="point" value="${places.lat.toFixed(5)}, ${places.lon.toFixed(5)}"></label>
      <label>${escapeHtml(t("prefixes.source"))} <input name="source" placeholder="Wikidata (CC0)"></label>
      <label>${escapeHtml(t("prefixes.wikidata"))} <input name="wikidata" placeholder="Q74618"></label>
      <p class="hint-text">${escapeHtml(t("prefixes.newHint"))}</p>
      <div class="prefix-point-map"></div>
    </fieldset>`;
  box.hidden = false;
  const field = (name) => box.querySelector(`[name="${name}"]`);
  const point = () => {
    const m = /^\s*(-?\d+(?:\.\d+)?)\s*[,;\s]\s*(-?\d+(?:\.\d+)?)\s*$/.exec(field("point").value);
    return m && Math.abs(m[1]) <= 90 && Math.abs(m[2]) <= 180 ? { lat: Number(m[1]), lon: Number(m[2]) } : null;
  };
  let map = null;
  const toggle = () => {
    const isNew = field("locality").value === NEW;
    box.querySelector(".prefix-new").hidden = !isNew;
    if (!isNew || map) return;
    map = pointPickerMap(box.querySelector(".prefix-point-map"), places, row.quayIds, (p) => { field("point").value = `${p.lat.toFixed(5)}, ${p.lng.toFixed(5)}`; });
    field("point").addEventListener("change", () => { const p = point(); if (p) map.moveTo(p); });
  };
  field("locality").addEventListener("change", toggle);
  return {
    remove: () => map?.remove(),
    value: () => {
      const code = field("locality").value;
      if (!code) throw new Error(t("prefixes.choosePlaceError"));
      if (code !== NEW) return { localityCode: code };
      const p = point();
      if (!p) throw new Error(t("prefixes.pointError"));
      return { newPlace: { names: Object.fromEntries(langs.map((l) => [l, field("name-" + l).value])), ...p,
        sourceNote: field("source").value, wikidataId: field("wikidata").value } };
    },
  };
}

// Kaartje met een versleepbaar punt en de quays van het voorvoegsel (de grote kaart ligt achter het venster).
function pointPickerMap(container, start, quayIds, onMove) {
  const quays = quayIds.map((id) => state.stopsById.get(id)).filter((p) => p && p.lon != null).map((p) => [p.lon, p.lat]);
  const map = new maplibregl.Map({ container, center: [start.lon, start.lat], zoom: mapZoom(14), maxZoom: mapZoom(MAX_ZOOM),
    dragRotate: false, pitchWithRotate: false, touchPitch: false,
    style: { version: 8, sources: { osm: state.map.getStyle().sources.osm,
      quays: { type: "geojson", data: { type: "Feature", properties: {}, geometry: { type: "MultiPoint", coordinates: quays } } } },
    layers: [{ id: "osm", type: "raster", source: "osm" },
      { id: "quays", type: "circle", source: "quays", paint: { "circle-radius": 5, "circle-color": STOP_COLOR, "circle-stroke-color": "#ffffff", "circle-stroke-width": 1.5 } }] } });
  if (quays.length) map.fitBounds(ringBounds([...quays, [start.lon, start.lat]]), { padding: 30, maxZoom: mapZoom(15), animate: false });
  const marker = new maplibregl.Marker({ color: "#d4541c", draggable: true }).setLngLat([start.lon, start.lat]).addTo(map);
  marker.on("dragend", () => onMove(marker.getLngLat()));
  map.on("click", (e) => { marker.setLngLat(e.lngLat); onMove(e.lngLat); });
  // Ook als het venster dichtgaat of de lijst opnieuw getekend wordt: anders blijft elke keer een WebGL-context open.
  const watcher = new MutationObserver(() => { if (!container.isConnected) remove(); });
  watcher.observe(document.getElementById("dialog-box"), { childList: true, subtree: true });
  let removed = false;
  function remove() {
    if (removed) return;
    removed = true;
    watcher.disconnect();
    map.remove();
  }
  return { remove, moveTo: (p) => { marker.setLngLat([p.lon, p.lat]); map.easeTo({ center: [p.lon, p.lat] }); } };
}

// Overzicht NL CHB-koppelingen (ndov V225, ~2,7 s): bediende quays zonder koppeling en vervallen koppelingen bovenaan.
// Koppelen gebeurt in de identifier-werklijst (chb#31, bron nlchb_ours).
const nlChbView = { state: "", served: "", mode: "", export: "" };
async function openNlChbDialog() {
  const states = ["missing", "lapsed", "ambiguous", "station", "active"];
  const exports = ["be_spr_fallback", "nl_quay", "nl_station", "cross_ref", "be_spr", "be_spr_alerted", "left_out"];
  showDialog(`
    <h2>${escapeHtml(t("toolbar.nlChb"))}</h2>
    <p class="hint-text">${escapeHtml(t("nlChb.hint"))}</p>
    <div id="names-filters">
      <select id="nl-state"><option value="">${escapeHtml(t("nlChb.allStates"))}</option>${states.map((s) => `<option value="${s}">${escapeHtml(t("nlChb.state." + s))}</option>`).join("")}</select>
      <select id="nl-served"><option value="">${escapeHtml(t("nlChb.allServed"))}</option><option value="1">${escapeHtml(t("nlChb.servedOnly"))}</option><option value="0">${escapeHtml(t("nlChb.notServedOnly"))}</option></select>
      <select id="nl-export"><option value="">${escapeHtml(t("nlChb.allExports"))}</option>${exports.map((s) => `<option value="${s}">${escapeHtml(t("nlChb.export." + s))}</option>`).join("")}</select>
      <select id="nl-mode"><option value="">${escapeHtml(t("nlChb.allModes"))}</option></select>
      <span id="nl-count" class="hint-text">${escapeHtml(t("common.loading"))}</span>
    </div>
    <ul id="names-list"></ul>
    <button type="button" class="secondary" id="nl-more" hidden>${escapeHtml(t("report.loadMore"))}</button>
    <div class="dialog-actions">
      <button type="button" class="secondary" id="nl-map">${escapeHtml(t("place.showOnMap"))}</button>
      <button type="button" class="secondary" id="nl-worklist">${escapeHtml(t("nlChb.toWorklist"))}</button>
      <button type="button" class="secondary" id="nl-close">${escapeHtml(t("common.close"))}</button>
    </div>
  `);
  document.getElementById("nl-close").addEventListener("click", closeDialog);
  document.getElementById("nl-worklist").addEventListener("click", () => guarded(openIdentifiersDialog));
  // Eerst wat de export als reserve schrijft (te koppelen), dan vervallen/dubbelzinnig, dan wat al goed is, weggelaten laatst.
  const rank = (r) => r.export === "be_spr_fallback" ? 0 : r.state === "lapsed" ? 1 : r.state === "ambiguous" ? 2
    : r.export === "be_spr" ? 3 : r.export === "left_out" ? 5 : 4;
  const rows = (await apiFetch("/api/review/nl-chb")).sort((a, b) => rank(a) - rank(b));
  const select = (id) => document.getElementById(id);
  if (!select("nl-count")) return;
  const modes = [...new Set(rows.map((r) => r.transportMode).filter(Boolean))].sort();
  select("nl-mode").insertAdjacentHTML("beforeend", modes.map((m) => `<option value="${escapeHtml(m)}">${escapeHtml(m)}</option>`).join(""));
  let shown = 100;
  const filtered = () => rows.filter((r) => (!nlChbView.state || r.state === nlChbView.state)
    && (!nlChbView.served || r.served === (nlChbView.served === "1")) && (!nlChbView.mode || r.transportMode === nlChbView.mode)
    && (!nlChbView.export || r.export === nlChbView.export));

  function render() {
    const list = select("names-list");
    const rowsNow = filtered();
    const perState = states.map((s) => [s, rowsNow.filter((r) => r.state === s).length]).filter(([, n]) => n);
    select("nl-count").innerHTML = escapeHtml(t("nlChb.count", { n: rowsNow.length })) + perState.map(([s, n]) =>
      ` · <span class="nl-dot" style="border-color:${NL_STATE_COLOR[s]}"></span>${escapeHtml(t("nlChb.state." + s))} ${n}`).join("");
    list.innerHTML = rowsNow.length ? "" : `<li class="report-item">${escapeHtml(t("nlChb.none"))}</li>`;
    for (const r of rowsNow.slice(0, shown)) {
      const li = document.createElement("li");
      li.className = "report-item";
      li.innerHTML = `${escapeHtml(r.quayName)} ${nlChbBadge(r)} ${nlExportBadge(r)} ${r.transportMode ? modeBadge(r.transportMode) : ""}
        <span class="hint-text">· ${escapeHtml(t(r.served ? "nlChb.servedShort" : "nlChb.notServedShort"))}</span>
        <div class="report-item-sub">${escapeHtml([r.nlName, r.nlPlatformId ?? r.nlQuayId ?? r.nlQuayCode ?? r.nlStationId, r.nlStatus !== "available" ? r.nlStatus : null,
          r.distanceM != null ? t("nlChb.meters", { m: r.distanceM }) : null, ...nlChbFacts(r)].filter(Boolean).join(" · "))}</div>`;
      li.addEventListener("click", () => {
        closeDialog();
        selectStop(r.quayId);
      });
      list.appendChild(li);
    }
    select("nl-more").hidden = rowsNow.length <= shown;
  }

  for (const key of ["state", "served", "mode", "export"]) {
    const el = select("nl-" + key);
    el.value = nlChbView[key];
    el.addEventListener("change", () => { nlChbView[key] = el.value; shown = 100; render(); });
  }
  select("nl-more").addEventListener("click", () => { shown += 100; render(); });
  select("nl-map").addEventListener("click", () => {
    const rowsNow = filtered();
    closeDialog();
    showQuayMarks(rowsNow.map((r) => r.quayId), rowsNow.map((r) => NL_STATE_COLOR[r.state]));
  });
  render();
}

// Toegankelijkheid: bronnen die elkaar tegenspreken (ndov V228-V230, chb#36). De database kiest de winnaar
// (vaste rang per bron); een curator zet een curated waarde met reden en datum, die wint van alles.
// "Open": de export publiceert nog een bronwaarde; "opgelost": curated wint; "nakijken": epiap_curation_check.
const epiapView = { view: "open", operator: "" };
async function openEpiapDialog() {
  showDialog(`
    <h2>${escapeHtml(t("toolbar.epiap"))}</h2>
    <p class="hint-text">${escapeHtml(t("epiap.hint"))}</p>
    <div id="names-filters">
      <select id="epiap-view">${["open", "curated", "check"].map((v) => `<option value="${v}">${escapeHtml(t("epiap.view." + v))}</option>`).join("")}</select>
      <select id="epiap-operator"><option value="">${escapeHtml(t("epiap.allOperators"))}</option></select>
      <span id="epiap-count" class="hint-text">${escapeHtml(t("common.loading"))}</span>
    </div>
    <ul id="names-list"></ul>
    <div class="dialog-actions">
      <button type="button" class="secondary" id="epiap-csv">${escapeHtml(t("epiap.csv"))}</button>
      <button type="button" class="secondary" id="epiap-map">${escapeHtml(t("place.showOnMap"))}</button>
      <button type="button" class="secondary" id="epiap-close">${escapeHtml(t("common.close"))}</button>
    </div>
  `);
  const el = (id) => document.getElementById(id);
  el("epiap-close").addEventListener("click", closeDialog);
  let conflicts = [];
  let checks = [];
  const split = (s) => { const [source, value, observedAt] = s.split("|"); return { source, value, observedAt }; };
  const opSchema = (o) => o.split("|")[0];
  const candidatesText = (list) => list.map(split).map((c) => `${c.source}: ${c.value}${c.observedAt ? " (" + c.observedAt + ")" : ""}`).join(" · ");
  const filtered = () => epiapView.view === "check" ? checks : conflicts.filter((r) =>
    (epiapView.view === "curated") === (r.publishedSource === "curated")
    && (!epiapView.operator || r.operators.some((o) => opSchema(o) === epiapView.operator)));

  async function load() {
    [conflicts, checks] = await Promise.all([apiFetch("/api/review/epiap-conflicts"), apiFetch("/api/review/epiap-curation-checks")]);
    if (!el("epiap-count")) return;
    const ops = [...new Set(conflicts.flatMap((r) => r.operators.map(opSchema)))].sort();
    const select = el("epiap-operator");
    select.innerHTML = `<option value="">${escapeHtml(t("epiap.allOperators"))}</option>`
      + ops.map((o) => `<option value="${escapeHtml(o)}">${escapeHtml(o)}</option>`).join("");
    select.value = ops.includes(epiapView.operator) ? epiapView.operator : "";
    render();
  }

  async function act(errorEl, url, options) {
    errorEl.textContent = "";
    try {
      await apiFetch(url, options);
      await load();
    } catch (e) {
      showActionError(errorEl, e);
    }
  }

  const curatedUrl = (r) => `/api/elements/${r.elementId}/curated/${encodeURIComponent(r.key)}`;
  const nameLink = (r) => `<a href="#" class="epiap-open">${escapeHtml(r.name || String(r.elementId))}</a> <span class="badge">${escapeHtml(r.key)}</span>`;

  function wireOpen(li, r) {
    li.querySelector(".epiap-open").addEventListener("click", (event) => {
      event.preventDefault();
      closeDialog();
      selectStop(r.elementId);
    });
  }

  function conflictItem(r) {
    const li = document.createElement("li");
    li.className = "report-item prefix-row";
    const values = [...new Set(["true", "false", ...(r.netexClass === "StopPlace" ? ["partial"] : []), ...r.candidates.map((c) => split(c).value)])];
    const curated = r.publishedSource === "curated";
    li.innerHTML = `${nameLink(r)}
        <span class="hint-text">· ${escapeHtml(t("epiap.kind." + r.kind))} · ${escapeHtml(t("epiap.published", { value: r.publishedValue, source: r.publishedSource }))}</span>
      <div class="report-item-sub">${escapeHtml(candidatesText(r.candidates))}</div>
      <div class="report-item-sub">${escapeHtml(r.operators.map((o) => o.replace("|", " ")).join(" · ") || t("epiap.noOperator"))}</div>
      ${curated ? `<div class="report-item-sub">${escapeHtml([r.curatedNote, t("place.curatedBy", { by: r.curatedBy, date: r.curatedObservedAt })].join(" · "))}</div>` : ""}
      <form class="prefix-form">
        <select name="value">${values.map((v) => `<option${v === r.publishedValue ? " selected" : ""}>${escapeHtml(v)}</option>`).join("")}</select>
        <input type="date" name="observedAt" required value="${new Date().toISOString().slice(0, 10)}" title="${escapeHtml(t("epiap.observedAt"))}">
        <input name="note" required placeholder="${escapeHtml(t("epiap.note"))}">
        <button type="submit">${escapeHtml(t("epiap.set"))}</button>
        ${curated ? `<button type="button" class="secondary epiap-undo">${escapeHtml(t("prefixes.undo"))}</button>` : ""}
      </form>
      <span class="error-text"></span>`;
    wireOpen(li, r);
    const form = li.querySelector("form");
    const errorEl = li.querySelector(".error-text");
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      act(errorEl, curatedUrl(r), { method: "PUT", body: JSON.stringify({
        value: form.elements.value.value, observedAt: form.elements.observedAt.value, note: form.elements.note.value }) });
    });
    li.querySelector(".epiap-undo")?.addEventListener("click", () => act(errorEl, curatedUrl(r), { method: "DELETE" }));
    return li;
  }

  function checkItem(r) {
    const li = document.createElement("li");
    li.className = "report-item prefix-row";
    li.innerHTML = `${nameLink(r)}
        <span class="badge loc-reason ${r.reason === "stale" ? "" : "loc-muted"}" title="${escapeHtml(t("epiap.reasonHint." + r.reason))}">${escapeHtml(t("epiap.reason." + r.reason))}</span>
        <span class="hint-text">· curated: ${escapeHtml(r.curatedValue)} (${escapeHtml(r.curatedObservedAt ?? "")})</span>
      <div class="report-item-sub">${escapeHtml(candidatesText(r.others))}</div>
      <div class="report-item-sub">${escapeHtml(r.note ?? "")}</div>
      <button type="button" class="secondary epiap-undo">${escapeHtml(t("epiap.removeCurated"))}</button>
      <span class="error-text"></span>`;
    wireOpen(li, r);
    li.querySelector(".epiap-undo").addEventListener("click", () => act(li.querySelector(".error-text"), curatedUrl(r), { method: "DELETE" }));
    return li;
  }

  function render() {
    const list = el("names-list");
    const rows = filtered();
    el("epiap-operator").hidden = epiapView.view === "check";
    el("epiap-csv").hidden = epiapView.view === "check";
    el("epiap-count").textContent = t("epiap.count", { n: rows.length });
    list.innerHTML = rows.length ? "" : `<li class="report-item">${escapeHtml(t("epiap.none"))}</li>`;
    for (const r of rows) list.appendChild(epiapView.view === "check" ? checkItem(r) : conflictItem(r));
  }

  // Eén regel per vervoerdershalte, zodat elke vervoerder zijn eigen stop_id's krijgt.
  el("epiap-csv").addEventListener("click", () => {
    const q = (v) => `"${String(v ?? "").replaceAll('"', '""')}"`;
    const lines = [["operator", "operator_stop_id", "chb_id", "netex_class", "name", "key", "kind", "operator_value",
      "published_value", "published_source", "candidates"].join(",")];
    for (const r of filtered()) {
      const gtfs = r.candidates.map(split).find((c) => c.source === "gtfs")?.value;
      for (const o of r.operators.length ? r.operators : ["|"]) {
        const [schema, stopId] = o.split("|");
        if (epiapView.operator && schema !== epiapView.operator) continue;
        lines.push([schema, stopId, r.elementId, r.netexClass, r.name, r.key, r.kind, gtfs, r.publishedValue, r.publishedSource,
          candidatesText(r.candidates)].map(q).join(","));
      }
    }
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([lines.join("\r\n") + "\r\n"], { type: "text/csv;charset=utf-8" }));
    a.download = `accessibility-conflicts${epiapView.operator ? "-" + epiapView.operator : ""}-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
  });
  el("epiap-map").addEventListener("click", () => {
    const ids = filtered().map((r) => r.elementId);
    closeDialog();
    showQuayMarks(ids);
  });
  el("epiap-view").value = epiapView.view;
  el("epiap-view").addEventListener("change", () => { epiapView.view = el("epiap-view").value; render(); });
  el("epiap-operator").addEventListener("change", () => { epiapView.operator = el("epiap-operator").value; render(); });
  await load();
}

// chb.multimode_quay (ndov V145): hoort leeg te zijn. Blijft staan bij een vervoerder zonder splitsing
// of als een curator de quays van één halte samenvoegde.
async function openMultimodeQuaysDialog() {
  showDialog(`
    <h2>${escapeHtml(t("toolbar.multimodeQuays"))}</h2>
    <p class="hint-text">${escapeHtml(t("multimodeQuays.hint"))}</p>
    <ul id="names-list"><li class="report-item">${escapeHtml(t("common.loading"))}</li></ul>
    <div class="dialog-actions">
      <button type="button" class="secondary" id="multimode-close">${escapeHtml(t("common.close"))}</button>
    </div>
  `);
  document.getElementById("multimode-close").addEventListener("click", closeDialog);
  const rows = await apiFetch("/api/review/multimode-quays");
  const list = document.getElementById("names-list");
  if (!list) {
    return;
  }
  list.innerHTML = rows.length ? "" : `<li class="report-item">${escapeHtml(t("multimodeQuays.none"))}</li>`;
  for (const row of rows) {
    const li = document.createElement("li");
    li.className = "report-item";
    li.innerHTML = `${escapeHtml(row.name)}<div class="report-item-sub">${escapeHtml(row.modes.join(" + "))} · ${escapeHtml(row.sourceSchemas.join(", "))}</div>`;
    li.addEventListener("click", () => {
      closeDialog();
      selectStop(row.quayId);
    });
    list.appendChild(li);
  }
}

// chb.stop_group_candidate (ndov V143): voorstellen, de curator beslist. Afwijzen kan nog niet: een voorstel
// verdwijnt pas na groeperen. De ketting kan langer zijn dan de 150 m van de clustering (max_distance_m).
const CANDIDATE_WIDE_M = 150;

async function openGroupCandidatesDialog() {
  let rows = null;
  let filter = "";
  let scrollTop = 0;

  function render() {
    const list = document.getElementById("names-list");
    const needle = filter.trim().toLowerCase();
    const shown = rows.filter((row) => row.name.toLowerCase().includes(needle));
    document.getElementById("candidates-count").textContent = t("groupCandidates.count", { n: shown.length });
    list.innerHTML = shown.length ? "" : `<li class="report-item">${escapeHtml(t("groupCandidates.none"))}</li>`;
    for (const row of shown) {
      const li = document.createElement("li");
      li.className = "report-item tec-city-row";
      const wide = row.maxDistanceM > CANDIDATE_WIDE_M;
      li.innerHTML = `<div class="tec-city-name">${modeBadges(row)} ${escapeHtml(row.name)}
          <div class="report-item-sub">${escapeHtml(t("groupCandidates.meta", { count: row.quayIds.length, m: row.maxDistanceM }))}${wide ? ` · <span class="error-text">${escapeHtml(t("groupCandidates.wide", { m: CANDIDATE_WIDE_M }))}</span>` : ""}</div></div>
        <button type="button" class="secondary">${escapeHtml(t("groupCandidates.group"))}</button>`;
      li.querySelector(".tec-city-name").addEventListener("click", () => {
        closeDialog();
        selectStop(row.quayIds[0]);
      });
      li.querySelector("button").addEventListener("click", () => {
        scrollTop = list.scrollTop;
        openGroupDialog(row.quayIds, (grouped) => {
          if (grouped) rows = rows.filter((r) => r !== row);
          show();
        });
      });
      list.appendChild(li);
    }
    list.scrollTop = scrollTop;
  }

  function show() {
    showDialog(`
      <h2>${escapeHtml(t("toolbar.groupCandidates"))} ${helpLink("group")}</h2>
      <p class="hint-text">${escapeHtml(t("groupCandidates.hint", { m: CANDIDATE_WIDE_M }))}</p>
      <div id="names-filters">
        <input type="search" id="candidates-search" placeholder="${escapeHtml(t("report.filterPlaceholder"))}">
        <span id="candidates-count" class="hint-text"></span>
      </div>
      <ul id="names-list"><li class="report-item">${escapeHtml(t("common.loading"))}</li></ul>
      <div class="dialog-actions">
        <button type="button" class="secondary" id="candidates-close">${escapeHtml(t("common.close"))}</button>
      </div>
    `);
    document.getElementById("candidates-close").addEventListener("click", closeDialog);
    const search = document.getElementById("candidates-search");
    search.value = filter;
    search.addEventListener("input", () => {
      filter = search.value;
      scrollTop = 0;
      render();
    });
    if (rows) render();
  }

  show();
  rows = await apiFetch("/api/review/group-candidates");
  // Dialoog intussen gesloten of vervangen: niets meer te tekenen.
  if (document.getElementById("candidates-search")) render();
}

// Het enige signaal voor deze afwijkingen (ndov#75, chb#22): de tellers staan op de altijd zichtbare menuknop.
// Verversen bij het laden en na elke schrijfactie; een import zie je pas na herladen.

function refreshReviewCounts() {
  refreshModeMismatches().catch(console.error);
  refreshDuplicateQuays().catch(console.error);
  refreshUicConflicts().catch(console.error);
  refreshIdentifierConflicts().catch(console.error);
  refreshTotal("streetView", "/api/review/streetview").catch(console.error);
  refreshTotal("locationSuspects", "/api/review/location-suspects").catch(console.error);
  refreshTotal("sourceSpread", "/api/review/source-spread").catch(console.error);
}

// Informatieve teller (niet in het rode totaal op de rapportenknop): de total van een gepagineerde werklijst.
async function refreshTotal(key, url) {
  const rows = await apiFetch(url + "?limit=1");
  state.reviewCounts[key] = rows.length ? rows[0].total : 0;
  renderReviewCounts();
}

async function refreshIdentifierConflicts() {
  const rows = await apiFetch("/api/review/identifier-conflicts");
  state.reviewCounts.identifierConflicts = rows.length;
  renderReviewCounts();
  return rows;
}

async function refreshModeMismatches() {
  const rows = await apiFetch("/api/review/mode-mismatches");
  state.reviewCounts.modeMismatches = rows.length;
  renderReviewCounts();
  return rows;
}

async function refreshDuplicateQuays() {
  const rows = await apiFetch("/api/review/duplicate-quays");
  state.reviewCounts.duplicateQuays = rows.length;
  renderReviewCounts();
  return rows;
}

async function refreshUicConflicts() {
  const rows = await apiFetch("/api/review/uic-conflicts");
  state.reviewCounts.uicConflicts = rows.length;
  renderReviewCounts();
  return rows;
}

function renderReviewCounts() {
  const counts = state.reviewCounts;
  const total = counts.modeMismatches + counts.duplicateQuays + counts.uicConflicts + counts.identifierConflicts;
  for (const badge of document.querySelectorAll(".review-count")) {
    const n = badge.dataset.count === "total" ? total : counts[badge.dataset.count];
    badge.textContent = n;
    badge.hidden = n === 0;
  }
  // De aria-label van de knop gaat voor op zijn tekst, dus de tellers moeten er ook in.
  const reports = t("toolbar.reports");
  const parts = [];
  if (counts.modeMismatches) parts.push(t("modeMismatches.count", { n: counts.modeMismatches }));
  if (counts.duplicateQuays) parts.push(t("duplicateQuays.count", { n: counts.duplicateQuays }));
  if (counts.uicConflicts) parts.push(t("railUic.count", { n: counts.uicConflicts }));
  if (counts.identifierConflicts) parts.push(t("identifiers.count", { n: counts.identifierConflicts }));
  const label = parts.length ? `${reports} (${parts.join(", ")})` : reports;
  const summary = document.querySelector("#reports-menu summary");
  summary.setAttribute("aria-label", label);
  summary.title = parts.length ? label : "";
}

// chb.stop_place_mode_mismatch (V149) en chb.source_station_mode_mismatch (V144): horen leeg te zijn.
async function openModeMismatchesDialog() {
  showDialog(`
    <h2>${escapeHtml(t("toolbar.modeMismatches"))} ${helpLink("general")}</h2>
    <p class="hint-text">${escapeHtml(t("modeMismatches.hint"))}</p>
    <ul id="names-list"><li class="report-item">${escapeHtml(t("common.loading"))}</li></ul>
    <div class="dialog-actions">
      <button type="button" class="secondary" id="mode-mismatches-close">${escapeHtml(t("common.close"))}</button>
    </div>
  `);
  document.getElementById("mode-mismatches-close").addEventListener("click", closeDialog);
  const rows = await refreshModeMismatches();
  const list = document.getElementById("names-list");
  if (!list) {
    return;
  }
  list.innerHTML = rows.length ? "" : `<li class="report-item">${escapeHtml(t("modeMismatches.none"))}</li>`;
  for (const row of rows) {
    const parts = [t("modeMismatches.row", { quay: row.quayId, quayMode: row.quayMode || t("modeMismatches.mixedOrNoTrips"),
      stop: row.stopId, stopMode: row.stopMode || t("group.noMode") })];
    if (row.isWrapper) parts.push(t("kind.wrapper"));
    if (row.sourceStation) parts.push(`${t("panel.sourceStation")}: ${row.sourceStation}`);
    const li = document.createElement("li");
    li.className = "report-item";
    li.innerHTML = `${escapeHtml(row.name)}<div class="report-item-sub">${escapeHtml(parts.join(" · "))}</div>`;
    li.addEventListener("click", () => {
      closeDialog();
      selectStop(row.quayId);
    });
    list.appendChild(li);
  }
}

// chb#22: hoort leeg te zijn. Samenvoegen gaat via de gewone merge-dialoog, met de voorgestelde richting.
async function openDuplicateQuaysDialog() {
  showDialog(`
    <h2>${escapeHtml(t("toolbar.duplicateQuays"))} ${helpLink("merge")}</h2>
    <p class="hint-text">${escapeHtml(t("duplicateQuays.listHint"))}</p>
    <ul id="names-list"><li class="report-item">${escapeHtml(t("common.loading"))}</li></ul>
    <div class="dialog-actions">
      <button type="button" class="secondary" id="duplicate-quays-close">${escapeHtml(t("common.close"))}</button>
    </div>
  `);
  document.getElementById("duplicate-quays-close").addEventListener("click", closeDialog);
  const rows = await refreshDuplicateQuays();
  const list = document.getElementById("names-list");
  if (!list) {
    return;
  }
  list.innerHTML = rows.length ? "" : `<li class="report-item">${escapeHtml(t("duplicateQuays.none"))}</li>`;
  for (const row of rows) {
    const li = document.createElement("li");
    li.className = "report-item";
    li.innerHTML = `${escapeHtml(row.name)}<div class="report-item-sub">${escapeHtml(t("duplicateQuays.row",
      { quay: row.quayId, keep: row.keepId, stop: row.stopId, code: row.sourceStopCode }))}</div>`;
    li.addEventListener("click", () => {
      closeDialog();
      selectStop(row.stopId);
    });
    list.appendChild(li);
  }
}

// chb#29, ndov V185: één UIC = één rail-StopPlace. Conflicten horen leeg te zijn; de werklijst is curatorwerk.
async function openRailUicDialog() {
  showDialog(`
    <h2>${escapeHtml(t("toolbar.railUic"))} ${helpLink("merge")}</h2>
    <p class="hint-text">${escapeHtml(t("railUic.hint"))}</p>
    <h3>${escapeHtml(t("railUic.conflictsHeading"))}</h3>
    <ul id="uic-conflicts"><li class="report-item">${escapeHtml(t("common.loading"))}</li></ul>
    <h3 id="uic-worklist-heading"></h3>
    <ul id="names-list"><li class="report-item">${escapeHtml(t("common.loading"))}</li></ul>
    <div class="dialog-actions">
      <button type="button" class="secondary" id="rail-uic-close">${escapeHtml(t("common.close"))}</button>
    </div>
  `);
  document.getElementById("rail-uic-close").addEventListener("click", closeDialog);
  const [conflicts, worklist] = await Promise.all([refreshUicConflicts(), apiFetch("/api/review/rail-uic-worklist")]);
  const conflictList = document.getElementById("uic-conflicts");
  const list = document.getElementById("names-list");
  if (!conflictList || !list) {
    return;
  }
  const item = (text, sub, id) => {
    const li = document.createElement("li");
    li.className = "report-item";
    li.innerHTML = `${escapeHtml(text)}<div class="report-item-sub">${escapeHtml(sub)}</div>`;
    li.addEventListener("click", () => {
      closeDialog();
      selectStop(id);
    });
    return li;
  };
  conflictList.innerHTML = conflicts.length ? "" : `<li class="report-item">${escapeHtml(t("railUic.noConflicts"))}</li>`;
  for (const c of conflicts) {
    conflictList.appendChild(item(`UIC ${c.uic}: ${t("railUic.conflict." + c.kind)}`,
      t("railUic.conflictRow", { stops: c.stopPlaceIds.join(", "), quays: c.quayIds.join(", ") }), c.stopPlaceIds[0]));
  }
  document.getElementById("uic-worklist-heading").textContent = t("railUic.worklistHeading", { n: worklist.length });
  list.innerHTML = worklist.length ? "" : `<li class="report-item">${escapeHtml(t("railUic.worklistNone"))}</li>`;
  for (const w of worklist) {
    const target = w.suggestedStopPlaceId ? t("railUic.suggested", { id: w.suggestedStopPlaceId }) : t("railUic.noTarget");
    list.appendChild(item(w.name, t("railUic.row", { uic: w.uic, n: w.quayIds.length, target }),
      w.suggestedStopPlaceId ?? w.wrapperIds[0]));
  }
}

// chb#31, ndov V193: externe ids. Conflicten horen leeg te zijn; de werklijst = ids die een importer nodig
// heeft en nog niemand koppelde, met de dichtstbijzijnde StopPlace als suggestie (en zijn soort: kan een bushalte zijn).
const RAIL_SCHEMES = ["uic", "db_eva", "ns_iff"];

async function openIdentifiersDialog() {
  showDialog(`
    <h2>${escapeHtml(t("toolbar.identifiers"))}</h2>
    <p class="hint-text">${escapeHtml(t("identifiers.hint"))}</p>
    <h3>${escapeHtml(t("railUic.conflictsHeading"))}</h3>
    <ul id="identifier-conflicts"><li class="report-item">${escapeHtml(t("common.loading"))}</li></ul>
    <h3 id="identifier-worklist-heading"></h3>
    <span class="error-text" id="identifier-worklist-error"></span>
    <ul id="names-list"><li class="report-item">${escapeHtml(t("common.loading"))}</li></ul>
    <div class="dialog-actions">
      <button type="button" class="secondary" id="identifiers-close">${escapeHtml(t("common.close"))}</button>
    </div>
  `);
  document.getElementById("identifiers-close").addEventListener("click", closeDialog);
  const [conflicts, worklist] = await Promise.all([refreshIdentifierConflicts(), apiFetch("/api/review/identifier-worklist")]);
  const conflictList = document.getElementById("identifier-conflicts");
  const list = document.getElementById("names-list");
  if (!conflictList || !list) {
    return;
  }
  conflictList.innerHTML = conflicts.length ? "" : `<li class="report-item">${escapeHtml(t("railUic.noConflicts"))}</li>`;
  for (const c of conflicts) {
    const li = document.createElement("li");
    li.className = "report-item";
    li.innerHTML = `${escapeHtml(c.scheme + ":" + c.value)}<div class="report-item-sub">${escapeHtml(t("identifiers.conflictRow",
      { ids: c.objectIds.join(", "), origins: c.origins.join(", ") }))}</div>`;
    li.addEventListener("click", () => {
      closeDialog();
      selectStop(c.objectIds[0]);
    });
    conflictList.appendChild(li);
  }
  document.getElementById("identifier-worklist-heading").textContent = t("identifiers.worklistHeading", { n: worklist.length });
  list.innerHTML = worklist.length ? "" : `<li class="report-item">${escapeHtml(t("identifiers.worklistNone"))}</li>`;
  const link = async (w, objectId) => {
    await addIdentifier(objectId, w.scheme, w.value, `worklist ${w.source}`);
    closeDialog();
    await selectStop(objectId);
  };
  for (const w of worklist) {
    const suggestion = w.suggestedId == null ? t("identifiers.noSuggestion") : t("identifiers.suggestion", {
      name: w.suggestedName, id: w.suggestedId, m: w.suggestedDistanceM,
      kind: [w.suggestedStopType && stopTypeLabel(w.suggestedStopType), w.suggestedIsWrapper && t("kind.wrapper")].filter(Boolean).join(", ") || "-",
    });
    const li = document.createElement("li");
    li.className = "report-item";
    li.innerHTML = `${escapeHtml(w.name || w.value)}
      <div class="report-item-sub">${escapeHtml(`${w.scheme}:${w.value} · ${w.source}`)}</div>
      <div class="report-item-sub">${escapeHtml(suggestion)} ${w.suggestedTransportMode ? modeBadge(w.suggestedTransportMode) : ""}</div>
      <div class="dialog-actions">
        ${w.suggestedId != null ? `<button type="button" class="wl-link">${escapeHtml(t("identifiers.linkSuggestion"))}</button>` : ""}
        <button type="button" class="secondary wl-pick">${escapeHtml(t("identifiers.linkOther"))}</button>
        <button type="button" class="secondary wl-create">${escapeHtml(t("identifiers.createNew"))}</button>
      </div>`;
    // Klik op de rij (niet op een knop): de suggestie, of de locatie van de feed, op de kaart.
    li.addEventListener("click", (event) => {
      if (event.target.closest("button")) return;
      closeDialog();
      if (w.suggestedId != null) selectStop(w.suggestedId);
      else if (w.lat != null) state.map.easeTo({ center: [w.lon, w.lat], zoom: mapZoom(DETAIL_ZOOM) });
    });
    li.querySelector(".wl-link")?.addEventListener("click", () => link(w, w.suggestedId)
      .catch((e) => showActionError(document.getElementById("identifier-worklist-error"), e)));
    li.querySelector(".wl-pick").addEventListener("click", () => {
      closeDialog();
      if (w.lat != null) state.map.easeTo({ center: [w.lon, w.lat], zoom: mapZoom(DETAIL_ZOOM) });
      startPicking((id) => guarded(() => link(w, id)));
    });
    li.querySelector(".wl-create").addEventListener("click", () => openCreateDialog(
      { name: w.name, lat: w.lat, lon: w.lon, stopType: RAIL_SCHEMES.includes(w.scheme) ? "railStation" : "onstreetBus" },
      (id) => guarded(() => link(w, id))));
    list.appendChild(li);
  }
}

// Brusselse StopPlace-namen (chb#24, Business Rules §7). Deel 1 hoort leeg te zijn, deel 2 is een werklijst.
async function openBrusselsNamesDialog() {
  showDialog(`
    <h2>${escapeHtml(t("toolbar.brusselsNames"))}</h2>
    <p class="hint-text">${escapeHtml(t("brusselsNames.hint"))}</p>
    <ul id="names-list"><li class="report-item">${escapeHtml(t("common.loading"))}</li></ul>
    <h3>${escapeHtml(t("brusselsNames.pairsHeading"))}</h3>
    <p class="hint-text">${escapeHtml(t("brusselsNames.pairsHint"))}</p>
    <ul id="bru-pairs"></ul>
    <div class="dialog-actions">
      <button type="button" class="secondary" id="bru-close">${escapeHtml(t("common.close"))}</button>
    </div>
  `);
  document.getElementById("bru-close").addEventListener("click", closeDialog);
  const report = await apiFetch("/api/review/brussels-names");
  const list = document.getElementById("names-list");
  if (!list) {
    return;
  }
  const rows = report.stopPlaces;

  function renderStopPlaces() {
    list.innerHTML = rows.length ? "" : `<li class="report-item">${escapeHtml(t("brusselsNames.none"))}</li>`;
    for (const row of rows) {
      const sub = [
        row.blocking ? t("brusselsNames.blocking", { langs: row.disagreeLangs.join(", ") }) : t("brusselsNames.deviates"),
        t("kind." + row.kind) + (row.transportMode ? " · " + row.transportMode : ""),
        row.expected ? t("brusselsNames.expected", { name: row.expected }) : null,
        row.nameReason,
        row.curatorFr || row.curatorNl ? t("brusselsNames.curator", { fr: row.curatorFr || "–", nl: row.curatorNl || "–" }) : null,
        row.sources.join(", "),
      ].filter(Boolean).join(" · ");
      const li = document.createElement("li");
      li.className = "report-item tec-city-row";
      li.innerHTML = `<div class="tec-city-name">${escapeHtml(row.defaultName || String(row.id))}
          <div class="report-item-sub">${escapeHtml(sub)}</div></div>
        ${row.mivbFr && row.mivbNl ? `<button type="button">${escapeHtml(t("brusselsNames.adopt"))}</button>` : ""}
        <div class="error-text"></div>`;
      li.querySelector(".tec-city-name").addEventListener("click", () => {
        closeDialog();
        selectStop(row.id);
      });
      const button = li.querySelector("button");
      if (button) {
        button.addEventListener("click", async () => {
          const errorEl = li.querySelector(".error-text");
          errorEl.textContent = "";
          button.disabled = true;
          try {
            for (const [key, value] of [["name_fr", row.mivbFr], ["name_nl", row.mivbNl]]) {
              await apiFetch("/api/stops/" + row.id + "/attributes/" + key, { method: "PUT", body: JSON.stringify({ value }) });
            }
            rows.splice(rows.indexOf(row), 1);
            renderStopPlaces();
          } catch (e) {
            button.disabled = false;
            showActionError(errorEl, e);
          }
        });
      }
      list.appendChild(li);
    }
  }
  renderStopPlaces();

  // Per MIVB-naam gegroepeerd: één groepering lost meestal alle paren van die naam op.
  const groups = new Map();
  for (const pair of report.pairs) {
    const name = pair.mivbFr === pair.mivbNl ? pair.mivbFr : pair.mivbFr + " / " + pair.mivbNl;
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name).push(pair);
  }
  const pairList = document.getElementById("bru-pairs");
  pairList.innerHTML = groups.size ? "" : `<li class="report-item">${escapeHtml(t("brusselsNames.noPairs"))}</li>`;
  for (const [name, pairs] of groups) {
    const groupLi = document.createElement("li");
    groupLi.className = "report-group";
    groupLi.innerHTML = `<div class="report-group-heading">${escapeHtml(name)}</div><ul></ul>`;
    for (const pair of pairs) {
      const li = document.createElement("li");
      li.className = "report-item";
      const other = [pair.otherFr, pair.otherNl].filter(Boolean).join(" / ");
      li.innerHTML = `${escapeHtml(other)}<div class="report-item-sub">${escapeHtml(t("brusselsNames.pair", {
        mivb: pair.mivbQuay, other: pair.otherQuay, source: pair.otherSource, mode: pair.transportMode, distance: pair.distanceM }))}</div>`;
      li.addEventListener("click", () => {
        closeDialog();
        selectStop(pair.mivbQuay);
      });
      groupLi.querySelector("ul").appendChild(li);
    }
    pairList.appendChild(groupLi);
  }
}

// --- Generieke dialoog -------------------------------------------------------

// Helppop-ups: samenvatting van de Business Rules CHB (ndov-repo), tekst in i18n.js (HELP_TEXTS, alleen Nederlands).
const HELP_SECTIONS = { group: "§1, §2", general: "§1, §7", stopType: "§3", merge: "§6", publicCode: "§4", names: "§5, §6" };

// Een link en geen <button>: een knop in een <label> wordt het gelabelde element, en dan opent een klik
// op de labeltekst de hulp in plaats van het veld te focussen.
function helpLink(topic) {
  const title = escapeHtml(HELP_TEXTS[topic].title);
  return `<a class="help-link" href="#" role="button" data-help="${topic}" title="${title}" aria-label="${title}">?</a>`;
}

// Een eigen <dialog>: die ligt boven #dialog-box, dus een half ingevuld formulier blijft staan.
function wireHelp() {
  document.addEventListener("click", (event) => {
    const topic = event.target.closest("[data-help]")?.dataset.help;
    if (!topic) return;
    event.preventDefault();
    document.getElementById("help-title").textContent = HELP_TEXTS[topic].title;
    document.getElementById("help-body").innerHTML = HELP_TEXTS[topic].body;
    document.getElementById("help-source").textContent = `Business Rules CHB ${HELP_SECTIONS[topic]}`;
    document.getElementById("help-dialog").showModal();
  });
}

function showDialog(html) {
  document.getElementById("dialog-box").innerHTML = html;
  document.getElementById("dialog-overlay").hidden = false;
}

function closeDialog() {
  document.getElementById("dialog-overlay").hidden = true;
  document.getElementById("dialog-box").innerHTML = "";
}

/**
 * Waarschuwing bij een reeds bestaande gelijknamige groeperingsknoop (backend antwoordt met 409).
 * Vervangt tijdelijk het open dialoogvenster; geeft true terug als de curator toch wil doorgaan,
 * false bij annuleren. Bij "toch doorgaan" blijft de waarschuwing staan tot de herhaalde aanvraag
 * slaagt (die roept dan zelf closeDialog aan).
 */
function confirmDuplicateName(name) {
  return new Promise((resolve) => {
    showDialog(`
      <h2>${escapeHtml(t("group.duplicateTitle"))}</h2>
      <p>${escapeHtml(t("group.duplicateWarn", { name }))}</p>
      <div class="dialog-actions">
        <button type="button" class="secondary" id="dup-cancel">${escapeHtml(t("common.cancel"))}</button>
        <button type="button" id="dup-proceed">${escapeHtml(t("group.duplicateProceed"))}</button>
      </div>
    `);
    document.getElementById("dup-cancel").addEventListener("click", () => { closeDialog(); resolve(false); });
    document.getElementById("dup-proceed").addEventListener("click", () => resolve(true));
  });
}

// --- Init --------------------------------------------------------------------

async function init() {
  setLang(initialLang());
  applyStaticTranslations(document);
  applyLangSwitchUi();
  wireLangSwitch();
  wireLogout();
  wireHelp();
  initMap();
  wireSearch();
  wireCopyIds();
  wireCreateNode();
  wireGroupMode();
  wireMergeMode();
  wireReport();
  wireMapLayerMenu();
  wireViewMenu();
  state.mapLayer = initialMapLayer();
  // Kaart laden ook als een van beide faalt: die heeft ze niet nodig (zonder /api/me = anoniem).
  await Promise.all([loadMe().then(loadIdentifierSchemes).catch(showError), loadStopPlaceTypes().catch(showError)]);
  applyMapLayerUi();
  applyViewToggleUi();
  await Promise.all([loadStops(), loadSplitTodo()]);
}

document.addEventListener("DOMContentLoaded", init);
