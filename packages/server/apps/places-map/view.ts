/**
 * Browser code of the places map view (see src/apps/places-map.ts). Bundled by
 * apps/build.mjs into one inline script. Draws the show_places result: the places as
 * numbered pins (NextBillion.ai purple) with a list; a pin or list row opens the place's
 * details. The places come from a search or are the ones the caller passed in.
 */
import { App, applyDocumentTheme } from '@modelcontextprotocol/ext-apps';
import {
  NB_COLORS,
  followDisplay,
  followTheme,
  sdk,
  sessionOf,
  showOnlyPopup,
  styleFor,
  whenMapReady,
  type MapSession,
  type NbMapInstance,
  type NbMarker,
  type NbPopup,
  type NbSdk,
  type Theme,
} from '../shared/map-common.js';

/** The show_places arguments, as the result echoes them in `request`. */
interface PlacesRequest {
  query?: string;
  categories?: string[];
  radius_m?: number;
  /** Places the caller passed in (shown as given, no search). */
  places?: unknown[];
  [option: string]: unknown;
}

interface Place {
  id?: string;
  title: string;
  address?: string;
  latitude: number;
  longitude: number;
  distance_m?: number;
  categories?: string[];
  phone?: string;
  website?: string;
}

interface PlacesResult {
  request: PlacesRequest;
  places: Place[];
}

/** Diameter of a numbered pin, in CSS pixels. */
const NUM_SIZE = 24;

const mapEl = document.getElementById('map') as HTMLDivElement;
const statusEl = document.getElementById('status') as HTMLDivElement;
const summaryEl = document.getElementById('summary') as HTMLDivElement;
const listEl = document.getElementById('list') as HTMLOListElement;

// Numbered pins and the details popup; colours follow the theme through CSS variables.
const style = document.createElement('style');
style.textContent = `
  :root { --nb-place: ${NB_COLORS.light.purple}; --nb-place-ring: #FFFFFF; }
  :root[data-theme="dark"] { --nb-place: ${NB_COLORS.dark.purple}; --nb-place-ring: #1B1C29; }
  .nb-num { width: ${NUM_SIZE}px; height: ${NUM_SIZE}px; border-radius: 50%; background: var(--nb-place);
    color: #fff; border: 2px solid var(--nb-place-ring); box-sizing: border-box; display: flex;
    align-items: center; justify-content: center; font: 600 12px/1 system-ui, -apple-system, sans-serif;
    cursor: pointer; box-shadow: 0 1px 4px rgba(0,0,0,.35); }
  .nb-num.on { transform: scale(1.25); }
  .nb-detail { max-width: 240px; }
  .nb-detail b { display: block; margin-bottom: 2px; }
  .nb-detail div { margin-top: 2px; }
  .nb-detail .nb-hint { display: block; }
  .nb-detail a { color: inherit; }
  #list .nb-dist { color: var(--nb-muted); }
  /* Block, so a wrapped row keeps its number next to the first line. */
  #list .nb-item { display: block; text-align: left; }
`;
document.head.appendChild(style);

let current:
  | {
      map: NbMapInstance;
      places: NbMarker[];
      session: MapSession;
      theme: Theme;
      nb: NbSdk;
    }
  | undefined;
let theme: Theme = 'light';
let shown: Place[] = [];

function showStatus(text: string): void {
  statusEl.textContent = text;
  statusEl.classList.add('visible');
}

function hideStatus(): void {
  statusEl.classList.remove('visible');
}

/** "350 m" or "1.2 km". */
function formatDistance(meters: number): string {
  return meters < 1000 ? `${Math.round(meters)} m` : `${(meters / 1000).toFixed(1)} km`;
}

function summaryText(result: PlacesResult): string {
  const req = result.request;
  const n = result.places.length;
  const plural = n === 1 ? '' : 's';
  if (req.places) return n === 0 ? 'None of the places could be located.' : `${n} place${plural}`;
  const what = req.query ? `"${req.query}"` : (req.categories ?? []).join(', ');
  const radius = req.radius_m ? ` within ${formatDistance(req.radius_m)}` : '';
  if (n === 0) return `No places found for ${what}${radius}.`;
  return `${n} place${plural} for ${what}${radius}`;
}

function renderList(places: Place[]): void {
  listEl.replaceChildren();
  places.forEach((p, index) => {
    const item = document.createElement('li');
    // A button, so keyboard users can tab to a place and open it with Enter or Space.
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'nb-item';
    const strong = document.createElement('strong');
    strong.textContent = p.title;
    button.append(strong);
    if (p.address) button.append(` · ${p.address}`);
    if (p.distance_m !== undefined) {
      const dist = document.createElement('span');
      dist.className = 'nb-dist';
      dist.textContent = ` · ${formatDistance(p.distance_m)}`;
      button.append(dist);
    }
    button.addEventListener('click', () => select(index));
    item.appendChild(button);
    listEl.appendChild(item);
  });
}

/** Flies to place `index`, opens its details and brings its pin to the front. */
function select(index: number): void {
  if (!current) return;
  const p = shown[index];
  if (!p) return;
  current.map.flyTo({ center: { lat: p.latitude, lng: p.longitude }, zoom: 16 });
  showOnlyPopup(current.places, index);
  current.places.forEach((m, i) => {
    m.getElement().style.zIndex = i === index ? '2' : '';
    m.getElement().classList.toggle('on', i === index);
  });
}

/**
 * A website as an http(s) URL: as given with a scheme, or with https:// added to a bare
 * domain (Places returns e.g. "www.example.com/"). Anything else: none (shown as text).
 */
function websiteUrl(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const candidate = /^https?:\/\//i.test(value)
    ? value
    : /^[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}(:\d+)?([/?#]\S*)?$/i.test(value)
      ? `https://${value}`
      : undefined;
  if (!candidate) return undefined;
  try {
    const parsed = new URL(candidate);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? candidate : undefined;
  } catch {
    return undefined;
  }
}

/** The details popup of a place: name, categories, address, distance, phone, website. */
function detailNode(p: Place, index: number): HTMLElement {
  const box = document.createElement('div');
  box.className = 'nb-detail';
  const title = document.createElement('b');
  title.textContent = `${index + 1}. ${p.title}`;
  box.append(title);
  const line = (text: string, className?: string): void => {
    const el = document.createElement('div');
    if (className) el.className = className;
    el.textContent = text;
    box.append(el);
  };
  if (p.categories?.length) line(p.categories.join(', '), 'nb-hint');
  if (p.address) line(p.address);
  if (p.distance_m !== undefined)
    line(`${formatDistance(p.distance_m)} from the centre`, 'nb-hint');
  if (p.phone) line(p.phone);
  const url = websiteUrl(p.website);
  if (url) {
    const row = document.createElement('div');
    const link = document.createElement('a');
    link.href = url;
    link.textContent = url.replace(/^https?:\/\//i, '').replace(/\/$/, '');
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    // The view runs in a sandboxed iframe: the host opens links when it can.
    link.addEventListener('click', (event) => {
      if (!app.getHostCapabilities()?.openLinks) return;
      event.preventDefault();
      void app.openLink({ url }).catch((error: unknown) => console.error(error));
    });
    row.append(link);
    box.append(row);
  } else if (p.website) {
    line(p.website);
  }
  return box;
}

function render(result: PlacesResult, session: MapSession | undefined): void {
  shown = result.places;
  hideStatus();
  current?.map.remove();
  current = undefined;
  summaryEl.textContent = summaryText(result);
  renderList(result.places);

  const nb = sdk();
  if (!nb || !session || result.places.length === 0) {
    // A host that declared it renders no views gets no map session: the text stays.
    mapEl.style.display = 'none';
    if (session && result.places.length > 0) {
      showStatus('The NextBillion.ai map could not be loaded.');
    }
    return;
  }
  try {
    drawMap(nb, session, result);
  } catch (error) {
    // E.g. no working WebGL: the summary and list are still shown.
    console.error(error);
    mapEl.style.display = 'none';
    showStatus('The NextBillion.ai map could not be loaded.');
  }
}

function drawMap(nb: NbSdk, session: MapSession, result: PlacesResult): void {
  mapEl.style.display = '';
  nb.setApiKey(session.token);
  const first = result.places[0]!;
  const nbmap = new nb.maps.Map({
    container: mapEl,
    style: styleFor(session, theme),
    center: { lat: first.latitude, lng: first.longitude },
    zoom: 14,
  });
  const map = nbmap.map;
  try {
    current = { map, places: [], session, theme, nb };
    drawPlaces(result.places);
  } catch (error) {
    map.remove();
    throw error;
  }
  map.on('load', () => refit());
  map.on('error', () => {
    if (current && Date.now() / 1000 >= current.session.expiresAt) {
      showStatus('This map has expired. Ask again to see it.');
    }
  });
}

/** Replaces the numbered pins with `places`. */
function drawPlaces(places: Place[]): void {
  if (!current) return;
  const { map, nb } = current;
  for (const marker of current.places) marker.remove();
  current.places = places.map((p, index) => {
    const el = document.createElement('div');
    el.className = 'nb-num';
    el.textContent = String(index + 1);
    el.setAttribute('aria-label', `${index + 1}. ${p.title}`);
    const popup: NbPopup = new nb.maps.Popup({
      offset: NUM_SIZE / 2 + 4,
      closeButton: true,
      maxWidth: '260px',
    }).setDOMContent(detailNode(p, index));
    const marker = new nb.maps.Marker({ element: el })
      .setLngLat({ lat: p.latitude, lng: p.longitude })
      .setPopup(popup)
      .addTo(map);
    el.addEventListener('click', () => {
      current?.places.forEach((m, i) => {
        m.getElement().classList.toggle('on', i === index);
        m.getElement().style.zIndex = i === index ? '2' : '';
      });
    });
    return marker;
  });
}

/** Frames every place. */
function refit(): void {
  if (!current || shown.length === 0) return;
  const points: Array<[number, number]> = shown.map((p) => [p.longitude, p.latitude]);
  // Unwrapped around the first place, so places across the 180° meridian are framed
  // where they are instead of across the whole world.
  const ref = points[0]![0];
  const lngs = points.map((p) => p[0] + 360 * Math.round((ref - p[0]) / 360));
  const lats = points.map((p) => p[1]);
  const west = Math.min(...lngs);
  const east = Math.max(...lngs);
  const south = Math.min(...lats);
  const north = Math.max(...lats);
  if (east - west < 1e-6 && north - south < 1e-6) {
    current.map.flyTo({ center: { lat: south, lng: west }, zoom: 15, duration: 0 });
    return;
  }
  current.map.fitBounds(
    [
      [west, south],
      [east, north],
    ],
    { padding: { top: 40, bottom: 30, left: 30, right: 30 }, maxZoom: 16, duration: 0 },
  );
}

/** Follows the host's (or the system's) light or dark theme: page and map style. */
function setTheme(next: Theme): void {
  theme = next;
  applyDocumentTheme(next);
  if (!current || current.theme === next) return;
  const before = current.theme;
  current.theme = next;
  const session = current.session;
  if (styleFor(session, before) !== styleFor(session, next)) {
    // No style diff: a full style load cancels a still-pending one.
    current.map.setStyle(styleFor(session, next), { diff: false });
  }
}

function isPlacesResult(value: unknown): value is PlacesResult {
  const r = value as PlacesResult;
  return typeof r?.request === 'object' && r.request !== null && Array.isArray(r.places);
}

const app = new App(
  { name: 'NextBillion.ai places map', version: '1.0.0' },
  { availableDisplayModes: ['inline', 'fullscreen'] },
);
const theming = followTheme(app, setTheme);
const display = followDisplay(app, mapEl, {
  resize: () => current?.map.resize(),
  refit: () => refit(),
});

app.ontoolresult = (result) => {
  if (result.isError || !isPlacesResult(result.structuredContent)) {
    mapEl.style.display = 'none';
    showStatus('The places could not be searched.');
    return;
  }
  const structured = result.structuredContent;
  // The map waits for the Web SDK, which loads in the background (see whenMapReady).
  whenMapReady(result._meta, () => render(structured, sessionOf(result._meta)));
};

app.ontoolcancelled = () => {
  mapEl.style.display = 'none';
  showStatus('The search was cancelled.');
};

app.onteardown = async () => {
  current?.map.remove();
  current = undefined;
  return {};
};

app.onerror = (error) => console.error(error);

void app.connect().then(() => {
  theming.connected();
  display.connected();
});
