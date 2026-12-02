/**
 * Browser code of the location map view (see src/apps/location-map.ts). Bundled by
 * apps/build.mjs into one inline script. The NextBillion.ai Web SDK is loaded by the
 * page itself (`window.nextbillion`); this script talks to the host over the MCP Apps
 * postMessage protocol and draws the places from the tool result.
 */
import { App } from '@modelcontextprotocol/ext-apps';

const MAP_SESSION_META_KEY = 'ai.nextbillion/mapSession';

interface MappedPlace {
  label: string;
  latitude: number;
  longitude: number;
}

interface MapSession {
  token: string;
  styleUrl: string;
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
  fitBounds(bounds: [[number, number], [number, number]], options?: Record<string, unknown>): void;
  flyTo(options: Record<string, unknown>): void;
  remove(): void;
}
interface NbMarker {
  setLngLat(lngLat: { lat: number; lng: number }): NbMarker;
  setPopup(popup: NbPopup): NbMarker;
  addTo(map: NbMapInstance): NbMarker;
  togglePopup(): NbMarker;
  remove(): void;
}
interface NbPopup {
  setText(text: string): NbPopup;
}

const mapEl = document.getElementById('map') as HTMLDivElement;
const statusEl = document.getElementById('status') as HTMLDivElement;
const listEl = document.getElementById('list') as HTMLOListElement;

let current: { map: NbMapInstance; markers: NbMarker[] } | undefined;

function showStatus(text: string): void {
  statusEl.textContent = text;
  statusEl.classList.add('visible');
}

function sdk(): NbSdk | undefined {
  return (window as unknown as { nextbillion?: NbSdk }).nextbillion;
}

function render(places: MappedPlace[], session: MapSession | undefined): void {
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
    // Without a map session (a host that did not declare MCP Apps on the request) the view
    // just lists the matches.
    mapEl.style.display = 'none';
    if (session !== undefined) showStatus('The NextBillion.ai map could not be loaded.');
  } else {
    mapEl.style.display = '';
    nb.setApiKey(session.token);
    const first = places[0]!;
    const nbmap = new nb.maps.Map({
      container: mapEl,
      style: session.styleUrl,
      center: { lat: first.latitude, lng: first.longitude },
      zoom: 15,
    });
    const map = nbmap.map;
    const markers = places.map((place, index) => {
      const popup = new nb.maps.Popup({ offset: 25, closeButton: false }).setText(place.label);
      return new nb.maps.Marker(index === 0 ? {} : { color: '#8a94a6', scale: 0.8 })
        .setLngLat({ lat: place.latitude, lng: place.longitude })
        .setPopup(popup)
        .addTo(map);
    });
    current = { map, markers };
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
      if (Date.now() / 1000 >= session.expiresAt) {
        showStatus('This map has expired. Ask again to see it.');
      }
    });
  }

  places.forEach((place, index) => {
    const item = document.createElement('li');
    item.textContent = `${place.label} (${place.latitude.toFixed(6)}, ${place.longitude.toFixed(6)})`;
    if (index === 0) item.className = 'nb-top';
    item.addEventListener('click', () => {
      if (!current) return;
      current.map.flyTo({ center: { lat: place.latitude, lng: place.longitude }, zoom: 16 });
      current.markers[index]?.togglePopup();
    });
    listEl.appendChild(item);
  });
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

void app.connect();
