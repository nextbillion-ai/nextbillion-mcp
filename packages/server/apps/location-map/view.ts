/**
 * Browser code of the location map view (see src/apps/location-map.ts). Bundled by
 * apps/build.mjs into one inline script. The NextBillion.ai Web SDK is loaded by the
 * page itself (`window.nextbillion`); this script talks to the host over the MCP Apps
 * postMessage protocol and draws the places from the tool result.
 */
import { App, applyDocumentTheme } from '@modelcontextprotocol/ext-apps';
import {
  NB_COLORS,
  followDisplay,
  followTheme,
  showOnlyPopup,
  popupOffsets,
  recolorPin,
  sdk,
  whenMapReady,
  sessionOf,
  styleFor,
  toCoordinate,
  type MapSession,
  type NbMapInstance,
  type NbMarker,
  type NbPopup,
  type NbSdk,
  type Theme,
} from '../shared/map-common.js';

/** Pin colours: logo blue for the top match, logo purple for the other matches. */
function pinColors(theme: Theme): { top: string; other: string } {
  return { top: NB_COLORS[theme].blue, other: NB_COLORS[theme].purple };
}

interface MappedPlace {
  label: string;
  latitude: number;
  longitude: number;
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
      showOnlyPopup(current.markers, index);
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
  const colors = pinColors(theme);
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
  refit = () => {
    // Frame the pins where they are now (the top one may have been dragged).
    if (markers.length < 2) {
      if (markers[0]) map.flyTo({ center: markers[0].getLngLat(), duration: 0 });
      return;
    }
    const lats = markers.map((m) => m.getLngLat().lat);
    const lngs = markers.map((m) => m.getLngLat().lng);
    map.fitBounds(
      [
        [Math.min(...lngs), Math.min(...lats)],
        [Math.max(...lngs), Math.max(...lats)],
      ],
      { padding: 60, maxZoom: 16, duration: 0 },
    );
  };
  map.on('load', () => {
    if (places.length > 1) refit?.();
    markers[0]?.togglePopup();
  });
  map.on('error', () => {
    if (current && Date.now() / 1000 >= current.session.expiresAt) {
      showStatus('This map has expired. Ask again to see it.');
    }
  });
}

/** Follows the host's (or the system's) light or dark theme: page colours, map style, pins. */
function setTheme(next: Theme): void {
  theme = next;
  applyDocumentTheme(next);
  if (!current || current.theme === next) return;
  const before = pinColors(current.theme);
  const after = pinColors(next);
  if (styleFor(current.session, current.theme) !== styleFor(current.session, next)) {
    // No style diff: a full style load cancels a still-pending one, so a quick switch back
    // cannot be overtaken by the slower earlier response.
    current.map.setStyle(styleFor(current.session, next), { diff: false });
  }
  current.markers.forEach((marker, index) => {
    if (index === 0) recolorPin(marker, before.top, after.top);
    else recolorPin(marker, before.other, after.other);
  });
  current.theme = next;
}

/**
 * The user dropped the top marker somewhere else: look up the address there (through the
 * host, with show_location, which also renews the map session) and tell the model.
 */
async function onDragEnd(lngLat: { lat: number; lng: number }): Promise<void> {
  const seq = ++dragSeq;
  const { latitude, longitude } = toCoordinate(lngLat);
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
      const session = sessionOf(result._meta);
      if (session && current) {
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

const app = new App(
  { name: 'NextBillion.ai location map', version: '1.0.0' },
  { availableDisplayModes: ['inline', 'fullscreen'] },
);

const theming = followTheme(app, setTheme);
/** Re-frames the current result; called after the host enlarges or shrinks the view. */
let refit: (() => void) | undefined;
const display = followDisplay(app, mapEl, {
  resize: () => current?.map.resize(),
  refit: () => {
    if (current) refit?.();
  },
});

app.ontoolresult = (result) => {
  if (result.isError) {
    mapEl.style.display = 'none';
    showStatus('The location could not be looked up.');
    return;
  }
  const structured = result.structuredContent as { places?: unknown[] } | undefined;
  const places = (structured?.places ?? []).filter(isPlace);
  // The map waits for the Web SDK, which loads in the background (see whenMapReady).
  whenMapReady(result._meta, () => render(places, sessionOf(result._meta)));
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
  theming.connected();
  display.connected();
});
