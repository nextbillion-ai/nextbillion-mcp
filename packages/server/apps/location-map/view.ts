/**
 * Browser code of the location map view (see src/apps/location-map.ts). Bundled by
 * apps/build.mjs into one inline script. The NextBillion.ai Web SDK is loaded by the
 * page itself (`window.nextbillion`); this script talks to the host over the MCP Apps
 * postMessage protocol and draws the places from the tool result.
 */
import { App, applyDocumentTheme } from '@modelcontextprotocol/ext-apps';

const MAP_SESSION_META_KEY = 'ai.nextbillion/mapSession';

type Theme = 'light' | 'dark';

/**
 * Pin colours: the NextBillion.ai logo's blue (top match) and purple (other matches), a
 * little lighter on the dark map so they stand out.
 */
const PIN_COLORS: Record<Theme, { top: string; other: string }> = {
  light: { top: '#0063B3', other: '#8E5CAC' },
  dark: { top: '#2F8FE0', other: '#A57CC4' },
};
/** Size of the SDK's default pin at scale 1 (anchored at its tip), and the pin-popup gap. */
const PIN_HEIGHT = 41;
const PIN_HALF_WIDTH = 13.5;
const POPUP_GAP = 6;

/**
 * Popup offset per anchor (the side of the popup that points at the pin): above the pin it
 * clears the whole pin plus a gap; beside or below it only needs to clear the pin's width,
 * so a popup placed beside the pin in a narrow map keeps its room.
 */
function popupOffsets(scale: number): Record<string, [number, number]> {
  const above = -(PIN_HEIGHT * scale + POPUP_GAP);
  const side = PIN_HALF_WIDTH * scale + POPUP_GAP;
  const middle = -(PIN_HEIGHT * scale) / 2;
  return {
    top: [0, POPUP_GAP],
    'top-left': [0, POPUP_GAP],
    'top-right': [0, POPUP_GAP],
    bottom: [0, above],
    'bottom-left': [side, above],
    'bottom-right': [-side, above],
    left: [side, middle],
    right: [-side, middle],
  };
}

interface MappedPlace {
  label: string;
  latitude: number;
  longitude: number;
}

interface MapSession {
  token: string;
  styleUrl: string;
  /** NextBillion.ai's dark map style (absent from sessions of servers before 0.6.3). */
  darkStyleUrl?: string;
  expiresAt: number;
}

/** The parts of the Web SDK (a MapLibre wrapper) this view uses. */
interface NbSdk {
  setApiKey(key: string): void;
  maps: {
    Map: new (options: Record<string, unknown>) => { map: NbMapInstance };
    Marker: new (options?: Record<string, unknown>) => NbMarker;
    Popup: new (options?: Record<string, unknown>) => NbPopup;
  };
}
interface NbMapInstance {
  on(event: string, cb: (e?: unknown) => void): void;
  setStyle(style: string, options?: { diff?: boolean }): void;
  fitBounds(bounds: [[number, number], [number, number]], options?: Record<string, unknown>): void;
  flyTo(options: Record<string, unknown>): void;
  remove(): void;
}
interface NbMarker {
  setLngLat(lngLat: { lat: number; lng: number }): NbMarker;
  getLngLat(): { lat: number; lng: number };
  on(event: string, cb: () => void): NbMarker;
  setPopup(popup: NbPopup): NbMarker;
  addTo(map: NbMapInstance): NbMarker;
  togglePopup(): NbMarker;
  getElement(): HTMLElement;
  remove(): void;
}
interface NbPopup {
  setText(text: string): NbPopup;
}

const mapEl = document.getElementById('map') as HTMLDivElement;
const statusEl = document.getElementById('status') as HTMLDivElement;
const listEl = document.getElementById('list') as HTMLOListElement;

let current:
  | {
      map: NbMapInstance;
      markers: NbMarker[];
      popups: NbPopup[];
      session: MapSession;
      theme: Theme;
    }
  | undefined;
/** The host's theme, or the system setting when the host does not say. */
let theme: Theme = 'light';
/** The places on screen; the first one follows the draggable marker. */
let shown: MappedPlace[] = [];
/** Increases with every drag, so a slow lookup cannot overwrite a newer one. */
let dragSeq = 0;

function showStatus(text: string): void {
  statusEl.textContent = text;
  statusEl.classList.add('visible');
}

function sdk(): NbSdk | undefined {
  return (window as unknown as { nextbillion?: NbSdk }).nextbillion;
}

function listLabel(place: MappedPlace): string {
  return `${place.label} (${place.latitude.toFixed(6)}, ${place.longitude.toFixed(6)})`;
}

function render(places: MappedPlace[], session: MapSession | undefined): void {
  shown = places.map((p) => ({ ...p }));
  dragSeq++;
  listEl.replaceChildren();
  statusEl.classList.remove('visible');
  current?.map.remove();
  current = undefined;

  if (places.length === 0) {
    mapEl.style.display = 'none';
    showStatus('No location found.');
    return;
  }

  const nb = sdk();
  const mapAvailable = nb !== undefined && session !== undefined;
  if (!mapAvailable) {
    // Without a map session (a host that declared it renders no views) the view
    // just lists the matches.
    mapEl.style.display = 'none';
    if (session !== undefined) showStatus('The NextBillion.ai map could not be loaded.');
  } else {
    try {
      drawMap(nb, session, places);
    } catch (error) {
      // E.g. no working WebGL: the matches are still listed below.
      console.error(error);
      mapEl.style.display = 'none';
      showStatus('The NextBillion.ai map could not be loaded.');
    }
  }

  places.forEach((place, index) => {
    const item = document.createElement('li');
    item.textContent = listLabel(place);
    if (index === 0) item.className = 'nb-top';
    item.addEventListener('click', () => {
      if (!current) return;
      const target = shown[index] ?? place;
      current.map.flyTo({ center: { lat: target.latitude, lng: target.longitude }, zoom: 16 });
      current.markers[index]?.togglePopup();
    });
    listEl.appendChild(item);
  });
}

function drawMap(nb: NbSdk, session: MapSession, places: MappedPlace[]): void {
  mapEl.style.display = '';
  nb.setApiKey(session.token);
  const first = places[0]!;
  const nbmap = new nb.maps.Map({
    container: mapEl,
    style: styleFor(session, theme),
    center: { lat: first.latitude, lng: first.longitude },
    zoom: 15,
  });
  const map = nbmap.map;
  try {
    addMarkers(nb, map, session, places);
  } catch (error) {
    map.remove();
    throw error;
  }
}

function addMarkers(
  nb: NbSdk,
  map: NbMapInstance,
  session: MapSession,
  places: MappedPlace[],
): void {
  const popups: NbPopup[] = [];
  const colors = PIN_COLORS[theme];
  const markers = places.map((place, index) => {
    const top = index === 0;
    const scale = top ? 1 : 0.8;
    const popup = new nb.maps.Popup({ offset: popupOffsets(scale), closeButton: false }).setText(
      place.label,
    );
    popups.push(popup);
    return new nb.maps.Marker({
      color: top ? colors.top : colors.other,
      scale,
      ...(top ? { draggable: true } : {}),
    })
      .setLngLat({ lat: place.latitude, lng: place.longitude })
      .setPopup(popup)
      .addTo(map);
  });
  markers[0]!.on('dragend', () => void onDragEnd(markers[0]!.getLngLat()));
  current = { map, markers, popups, session, theme };
  map.on('load', () => {
    if (places.length > 1) {
      const lats = places.map((p) => p.latitude);
      const lngs = places.map((p) => p.longitude);
      map.fitBounds(
        [
          [Math.min(...lngs), Math.min(...lats)],
          [Math.max(...lngs), Math.max(...lats)],
        ],
        { padding: 60, maxZoom: 16, duration: 0 },
      );
    }
    markers[0]?.togglePopup();
  });
  map.on('error', () => {
    if (current && Date.now() / 1000 >= current.session.expiresAt) {
      showStatus('This map has expired. Ask again to see it.');
    }
  });
}

function styleFor(session: MapSession, which: Theme): string {
  return which === 'dark' && session.darkStyleUrl ? session.darkStyleUrl : session.styleUrl;
}

/** Follows the host's (or the system's) light or dark theme: page colours, map style, pins. */
function setTheme(next: Theme): void {
  theme = next;
  applyDocumentTheme(next);
  if (!current || current.theme === next) return;
  const before = PIN_COLORS[current.theme];
  const after = PIN_COLORS[next];
  if (styleFor(current.session, current.theme) !== styleFor(current.session, next)) {
    // No style diff: a full style load cancels a still-pending one, so a quick switch back
    // cannot be overtaken by the slower earlier response.
    current.map.setStyle(styleFor(current.session, next), { diff: false });
  }
  // The SDK pin is an SVG whose body is filled with the marker colour.
  current.markers.forEach((marker, index) => {
    const [from, to] = index === 0 ? [before.top, after.top] : [before.other, after.other];
    for (const el of marker.getElement().querySelectorAll(`[fill="${from}"]`)) {
      el.setAttribute('fill', to);
    }
  });
  current.theme = next;
}

const systemDark = window.matchMedia?.('(prefers-color-scheme: dark)');

function systemTheme(): Theme {
  return systemDark?.matches ? 'dark' : 'light';
}

/**
 * The user dropped the top marker somewhere else: look up the address there (through the
 * host, with show_location, which also renews the map session) and tell the model.
 */
async function onDragEnd(lngLat: { lat: number; lng: number }): Promise<void> {
  const seq = ++dragSeq;
  const latitude = Number(lngLat.lat.toFixed(6));
  // A drag across the antimeridian yields longitudes beyond ±180; tools accept [-180, 180].
  const longitude = Number((((((lngLat.lng + 180) % 360) + 360) % 360) - 180).toFixed(6));
  let place: MappedPlace = { label: `${latitude}, ${longitude}`, latitude, longitude };
  updateTop(place, 'Looking up the address…');

  const caps = app.getHostCapabilities();
  if (caps?.serverTools) {
    try {
      const result = await app.callServerTool({
        name: 'show_location',
        arguments: { coordinate: { latitude, longitude } },
      });
      if (seq !== dragSeq) return;
      const found = (result.structuredContent as { places?: unknown[] } | undefined)?.places?.[0];
      if (!result.isError && isPlace(found)) place = { ...found, latitude, longitude };
      const session = (result._meta as Record<string, unknown> | undefined)?.[MAP_SESSION_META_KEY];
      if (isSession(session) && current) {
        sdk()?.setApiKey(session.token);
        current.session = session;
      }
    } catch (error) {
      console.error(error);
      if (seq !== dragSeq) return;
    }
  }
  updateTop(place);

  if (caps?.updateModelContext) {
    const what = shown.length > 1 ? 'the top match' : 'the location';
    await app
      .updateModelContext({
        content: [
          {
            type: 'text',
            text:
              `The user dragged the map marker for ${what} to ${place.label} ` +
              `(latitude ${latitude}, longitude ${longitude}). Use this position when the ` +
              'user refers to the location on the map.',
          },
        ],
      })
      .catch((error: unknown) => console.error(error));
  }
}

function updateTop(place: MappedPlace, pending?: string): void {
  shown[0] = place;
  current?.popups[0]?.setText(pending ?? place.label);
  const item = listEl.firstElementChild;
  if (item)
    item.textContent = pending
      ? `${pending} (${place.latitude}, ${place.longitude})`
      : listLabel(place);
}

function isPlace(value: unknown): value is MappedPlace {
  const p = value as MappedPlace;
  return (
    typeof p?.label === 'string' &&
    typeof p.latitude === 'number' &&
    typeof p.longitude === 'number'
  );
}

function isSession(value: unknown): value is MapSession {
  const s = value as MapSession;
  return (
    typeof s?.token === 'string' &&
    typeof s.styleUrl === 'string' &&
    typeof s.expiresAt === 'number'
  );
}

const app = new App({ name: 'NextBillion.ai location map', version: '1.0.0' });

setTheme(systemTheme());
systemDark?.addEventListener('change', () => {
  if (!app.getHostContext()?.theme) setTheme(systemTheme());
});
app.onhostcontextchanged = (context) => {
  if (context.theme) setTheme(context.theme);
};

app.ontoolresult = (result) => {
  if (result.isError) {
    mapEl.style.display = 'none';
    showStatus('The location could not be looked up.');
    return;
  }
  const structured = result.structuredContent as { places?: unknown[] } | undefined;
  const places = (structured?.places ?? []).filter(isPlace);
  const session = (result._meta as Record<string, unknown> | undefined)?.[MAP_SESSION_META_KEY];
  render(places, isSession(session) ? session : undefined);
};

app.ontoolcancelled = () => {
  mapEl.style.display = 'none';
  showStatus('The lookup was cancelled.');
};

app.onteardown = async () => {
  current?.map.remove();
  current = undefined;
  return {};
};

app.onerror = (error) => console.error(error);

void app.connect().then(() => {
  const hostTheme = app.getHostContext()?.theme;
  if (hostTheme) setTheme(hostTheme);
});
