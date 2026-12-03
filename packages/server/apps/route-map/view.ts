/**
 * Browser code of the route map view (see src/apps/route-map.ts). Bundled by apps/build.mjs
 * into one inline script. Draws the show_directions result: the route line, the start, the
 * stops and the end. Every point can be dragged; the view then calls show_directions again
 * through the host with the moved point, redraws the route and tells the model.
 */
import { App, applyDocumentTheme } from '@modelcontextprotocol/ext-apps';
import {
  NB_COLORS,
  followDisplay,
  followTheme,
  PIN_HEIGHT,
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
import {
  DEFAULTS,
  avoidPhrase,
  label,
  renderControls,
  routeOptionsOf,
  type OptionValues,
  type RouteOptions,
} from '../shared/controls.js';

interface Coordinate {
  latitude: number;
  longitude: number;
}

/** The show_directions arguments, as the result echoes them in `request`. */
interface RouteRequest {
  origin: Coordinate;
  destination: Coordinate;
  waypoints?: Coordinate[];
  [option: string]: unknown;
}

interface RouteResult {
  request: RouteRequest;
  distance_m?: number;
  duration_s?: number;
  geometry?: string;
  warnings?: string[];
  restricted_segments?: Array<{ offset: number; length: number }>;
  /** Nearest address of each point (start, stops, end); null where none was found. */
  names?: Array<string | null>;
}

const ROUTE_SOURCE = 'nb-route';
const ROUTE_CASING = 'nb-route-casing';
const ROUTE_LINE = 'nb-route-line';
const RESTRICTED_SOURCE = 'nb-route-restricted';
const RESTRICTED_LINE = 'nb-route-restricted-line';
const RESTRICTED_COLOR: Record<Theme, string> = { light: '#D93025', dark: '#FF6B6B' };

/** Pin colours: start logo blue, end logo purple, stops a smaller blue. Route line blue. */
function colors(theme: Theme): { start: string; end: string; stop: string; line: string } {
  const nb = NB_COLORS[theme];
  return { start: nb.blue, end: nb.purple, stop: nb.blue, line: nb.blue };
}
const CASING_COLOR: Record<Theme, string> = { light: '#FFFFFF', dark: '#1B1C29' };

const mapEl = document.getElementById('map') as HTMLDivElement;
const statusEl = document.getElementById('status') as HTMLDivElement;
const summaryEl = document.getElementById('summary') as HTMLDivElement;
const listEl = document.getElementById('list') as HTMLOListElement;
/** The option row, between the map and the summary. */
const controlsEl = document.createElement('div');
controlsEl.id = 'controls';
mapEl.after(controlsEl);

let current:
  | {
      map: NbMapInstance;
      markers: NbMarker[];
      /** The always-open label above each marker ("Start", "Stop 1", "End"). */
      labels: NbPopup[];
      session: MapSession;
      theme: Theme;
      /** The route line as [lng, lat] pairs (empty when there is no route). */
      line: Array<[number, number]>;
      /** Stretches of the line that break road restrictions. */
      restricted: Array<Array<[number, number]>>;
    }
  | undefined;
let theme: Theme = 'light';
/** The last request: the points on screen in order (start, stops, end) and the options. */
let request: RouteRequest | undefined;
/** Nearest address of each point on screen, from the last result (missing: none known). */
let names: Array<string | null | undefined> = [];
/** Increases with every drag, so a slow recalculation cannot overwrite a newer one. */
let dragSeq = 0;
/** The editable options (from the tool result's _meta); undefined: no option row. */
let routeOptions: RouteOptions | undefined;
/** Truck options set in the chat, kept while the user tries another mode on the map. */
let truckStash: OptionValues = {};

function showStatus(text: string): void {
  statusEl.textContent = text;
  statusEl.classList.add('visible');
}

function hideStatus(): void {
  statusEl.classList.remove('visible');
}

/** Google encoded polyline, precision 5 (what show_directions returns). */
function decodePolyline(encoded: string): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  let index = 0;
  let lat = 0;
  let lng = 0;
  const next = (): number => {
    let result = 0;
    let shift = 0;
    let byte: number;
    do {
      byte = encoded.charCodeAt(index++) - 63;
      result |= (byte & 0x1f) << shift;
      shift += 5;
    } while (byte >= 0x20 && index < encoded.length);
    return result & 1 ? ~(result >> 1) : result >> 1;
  };
  while (index < encoded.length) {
    lat += next();
    lng += next();
    out.push([lng / 1e5, lat / 1e5]);
  }
  return out;
}

/**
 * Makes longitudes continuous (179.9 then 180.1, not -179.9) so a route across the
 * antimeridian is drawn and fitted locally instead of around the world.
 */
function unwrap(line: Array<[number, number]>): Array<[number, number]> {
  let shift = 0;
  return line.map(([lng, lat], i) => {
    if (i > 0) {
      const prev = line[i - 1]![0];
      if (lng - prev > 180) shift -= 360;
      else if (prev - lng > 180) shift += 360;
    }
    return [lng + shift, lat];
  });
}

function routeLine(result: RouteResult): {
  line: Array<[number, number]>;
  restricted: Array<Array<[number, number]>>;
} {
  const line = result.geometry ? unwrap(decodePolyline(result.geometry)) : [];
  const restricted = (result.restricted_segments ?? [])
    .map((s) => line.slice(s.offset, s.offset + s.length + 1))
    .filter((part) => part.length > 1);
  return { line, restricted };
}

function showWarnings(result: RouteResult): void {
  if (result.warnings?.length) showStatus(`⚠ ${result.warnings.join(' · ')}`);
  else hideStatus();
}

function pointsOf(req: RouteRequest): Coordinate[] {
  return [req.origin, ...(req.waypoints ?? []), req.destination];
}

function pointName(index: number, count: number): string {
  if (index === 0) return 'Start';
  if (index === count - 1) return 'End';
  return `Stop ${index}`;
}

/** A point's name inside a sentence: "the start", "stop 2", "the end". */
function movedName(index: number, count: number): string {
  const name = pointName(index, count).toLowerCase();
  return index === 0 || index === count - 1 ? `the ${name}` : name;
}

function pinColor(index: number, count: number, which: Theme): string {
  const c = colors(which);
  if (index === 0) return c.start;
  if (index === count - 1) return c.end;
  return c.stop;
}

function summaryText(result: RouteResult): string {
  if (result.distance_m === undefined || result.duration_s === undefined || !result.geometry) {
    return 'No route found between these points.';
  }
  const mode = ` · ${label(typeof result.request.mode === 'string' ? result.request.mode : DEFAULTS.mode!)}`;
  const avoid = avoidPhrase(result.request.avoid);
  return (
    `${(result.distance_m / 1000).toFixed(1)} km · ~${Math.round(result.duration_s / 60)} min` +
    // A preference: Directions may still use e.g. a toll road when there is no alternative.
    `${mode}${avoid ? ` · avoid ${avoid.toLowerCase()} where possible` : ''}`
  );
}

/** A point in a sentence for the model: "Start: <address> (lat, lng)". */
function describePoint(p: Coordinate, index: number, count: number): string {
  const name = names[index];
  return `${pointName(index, count)}: ${name ? `${name} ` : ''}(${p.latitude}, ${p.longitude})`;
}

function renderList(points: Coordinate[]): void {
  listEl.replaceChildren();
  points.forEach((p, index) => {
    const item = document.createElement('li');
    const name = names[index];
    const coords = document.createElement('span');
    coords.className = 'nb-coords';
    coords.textContent = `(${p.latitude.toFixed(6)}, ${p.longitude.toFixed(6)})`;
    item.append(`${pointName(index, points.length)}: ${name ? `${name} ` : ''}`, coords);
    item.addEventListener('click', () => {
      if (!current) return;
      const target = request ? (pointsOf(request)[index] ?? p) : p;
      current.map.flyTo({ center: { lat: target.latitude, lng: target.longitude }, zoom: 15 });
      // Bring this pin to the front: in a round trip the end pin covers the start pin.
      current.markers.forEach((m, i) => (m.getElement().style.zIndex = i === index ? '1' : ''));
      current.labels.forEach((l, i) => (l.getElement().style.zIndex = i === index ? '2' : ''));
    });
    listEl.appendChild(item);
  });
}

function render(result: RouteResult, session: MapSession | undefined, meta: unknown): void {
  request = result.request;
  names = result.names ?? [];
  routeOptions = routeOptionsOf(meta);
  truckStash = {};
  dragSeq++;
  showWarnings(result);
  current?.map.remove();
  current = undefined;
  summaryEl.textContent = summaryText(result);
  const points = pointsOf(result.request);
  renderList(points);

  const nb = sdk();
  if (!nb || !session) {
    // A host that declared it renders no views gets no map session: the text stays.
    mapEl.style.display = 'none';
    if (session) showStatus('The NextBillion.ai map could not be loaded.');
    return;
  }
  try {
    drawMap(nb, session, points, routeLine(result));
    drawControls();
  } catch (error) {
    // E.g. no working WebGL: the summary and points are still shown.
    console.error(error);
    mapEl.style.display = 'none';
    showStatus('The NextBillion.ai map could not be loaded.');
  }
}

function drawMap(
  nb: NbSdk,
  session: MapSession,
  points: Coordinate[],
  route: { line: Array<[number, number]>; restricted: Array<Array<[number, number]>> },
): void {
  const { line, restricted } = route;
  mapEl.style.display = '';
  nb.setApiKey(session.token);
  const nbmap = new nb.maps.Map({
    container: mapEl,
    style: styleFor(session, theme),
    center: { lat: points[0]!.latitude, lng: points[0]!.longitude },
    zoom: 12,
  });
  const map = nbmap.map;
  try {
    const draggable = Boolean(app.getHostCapabilities()?.serverTools);
    const markers = points.map((p, index) => {
      const end = index === 0 || index === points.length - 1;
      const scale = end ? 1 : 0.75;
      const marker = new nb.maps.Marker({
        color: pinColor(index, points.length, theme),
        scale,
        draggable,
      })
        .setLngLat({ lat: p.latitude, lng: p.longitude })
        .addTo(map);
      // Always open above the pin: clicks and map moves do not close it, and it never
      // takes the focus. A fixed anchor keeps it above even near the map's top edge.
      const labelPopup = new nb.maps.Popup({
        anchor: 'bottom',
        offset: [0, -(PIN_HEIGHT * scale + 2)],
        closeButton: false,
        closeOnClick: false,
        closeOnMove: false,
        focusAfterOpen: false,
        className: 'nb-label',
      })
        .setLngLat({ lat: p.latitude, lng: p.longitude })
        .setText(pointName(index, points.length))
        .addTo(map);
      marker.on('drag', () => labelPopup.setLngLat(marker.getLngLat()));
      marker.on('dragend', () => {
        labelPopup.setLngLat(marker.getLngLat());
        void onDragEnd(index, marker.getLngLat());
      });
      return { marker, labelPopup };
    });
    current = {
      map,
      markers: markers.map((m) => m.marker),
      labels: markers.map((m) => m.labelPopup),
      session,
      theme,
      line,
      restricted,
    };
    if (draggable) announceDragging();
  } catch (error) {
    map.remove();
    throw error;
  }
  // Fires for the first style and again after every theme switch (setStyle drops layers).
  map.on('style.load', () => drawRoute());
  refit = () => {
    // After a drag the route and markers have moved: frame what is drawn now.
    // The pins too: Directions may snap a point to a road, leaving its pin (and label)
    // outside the line's bounds.
    const drawn = current?.line ?? line;
    // Each pin moved to the route's copy of the world (the SDK may wrap a pin to the other
    // side of the 180° meridian while the line stays unwrapped).
    const ref = drawn.length > 1 ? drawn[0]![0]! : undefined;
    const pins = (current?.markers ?? []).map((m) => {
      const { lng, lat } = m.getLngLat();
      return [ref === undefined ? lng : lng + 360 * Math.round((ref - lng) / 360), lat];
    });
    const fit: number[][] = [...(drawn.length > 1 ? drawn : []), ...pins];
    if (fit.length === 0) return;
    const lngs = fit.map((c) => c[0]!);
    const lats = fit.map((c) => c[1]!);
    map.fitBounds(
      [
        [Math.min(...lngs), Math.min(...lats)],
        [Math.max(...lngs), Math.max(...lats)],
      ],
      // More room at the top for the labels above the pins.
      { padding: { top: 80, bottom: 40, left: 50, right: 50 }, maxZoom: 15, duration: 0 },
    );
  };
  map.on('load', () => refit?.());
  map.on('error', () => {
    if (current && Date.now() / 1000 >= current.session.expiresAt) {
      showStatus('This map has expired. Ask again to see it.');
    }
  });
}

/** Adds the route layers to the current style, or updates their data and colours. */
function drawRoute(): void {
  if (!current) return;
  const { map, line } = current;
  const data = {
    type: 'Feature',
    properties: {},
    geometry: { type: 'LineString', coordinates: line },
  };
  const restrictedData = {
    type: 'Feature',
    properties: {},
    geometry: { type: 'MultiLineString', coordinates: current.restricted },
  };
  const source = map.getSource(ROUTE_SOURCE);
  if (source) {
    source.setData(data);
    map.getSource(RESTRICTED_SOURCE)?.setData(restrictedData);
  } else {
    // Below the first label layer, so street names stay readable on top of the route.
    const firstSymbol = map.getStyle()?.layers?.find((l) => l.type === 'symbol')?.id;
    map.addSource(ROUTE_SOURCE, { type: 'geojson', data });
    map.addLayer(
      {
        id: ROUTE_CASING,
        type: 'line',
        source: ROUTE_SOURCE,
        layout: { 'line-join': 'round', 'line-cap': 'round' },
        paint: { 'line-color': CASING_COLOR[current.theme], 'line-width': 9 },
      },
      firstSymbol,
    );
    map.addLayer(
      {
        id: ROUTE_LINE,
        type: 'line',
        source: ROUTE_SOURCE,
        layout: { 'line-join': 'round', 'line-cap': 'round' },
        paint: { 'line-color': colors(current.theme).line, 'line-width': 5 },
      },
      firstSymbol,
    );
    map.addSource(RESTRICTED_SOURCE, { type: 'geojson', data: restrictedData });
    map.addLayer(
      {
        id: RESTRICTED_LINE,
        type: 'line',
        source: RESTRICTED_SOURCE,
        layout: { 'line-join': 'round', 'line-cap': 'round' },
        paint: { 'line-color': RESTRICTED_COLOR[current.theme], 'line-width': 5 },
      },
      firstSymbol,
    );
  }
}

/** Follows the host's (or the system's) light or dark theme: page, map style, pins, route. */
function setTheme(next: Theme): void {
  theme = next;
  applyDocumentTheme(next);
  if (!current || current.theme === next) return;
  const before = current.theme;
  const count = current.markers.length;
  current.markers.forEach((marker, index) =>
    recolorPin(marker, pinColor(index, count, before), pinColor(index, count, next)),
  );
  current.theme = next;
  const session = current.session;
  if (styleFor(session, before) !== styleFor(session, next)) {
    // No style diff: a full style load cancels a still-pending one, so a quick switch back
    // cannot be overtaken by the slower earlier response. style.load redraws the route.
    current.map.setStyle(styleFor(session, next), { diff: false });
  } else if (current.map.getLayer(ROUTE_LINE)) {
    current.map.setPaintProperty(ROUTE_LINE, 'line-color', colors(next).line);
    current.map.setPaintProperty(ROUTE_CASING, 'line-color', CASING_COLOR[next]);
    current.map.setPaintProperty(RESTRICTED_LINE, 'line-color', RESTRICTED_COLOR[next]);
  }
}

/** Draws the option row (only when the host lets the view recalculate the route). */
function drawControls(): void {
  if (!routeOptions || !request || !current || !app.getHostCapabilities()?.serverTools) {
    controlsEl.replaceChildren();
    return;
  }
  renderControls(controlsEl, routeOptions, request, (patch) => void onOptionsChange(patch));
}

/** The user changed an option on the map: recalculate with it and tell the model. */
async function onOptionsChange(patch: OptionValues): Promise<void> {
  if (!request || !routeOptions) return;
  const next: RouteRequest = { ...request, ...patch };
  const truckKeys = routeOptions.readOnly;
  if ('mode' in patch && request.mode === 'truck' && next.mode !== 'truck') {
    // Truck options are invalid for other modes: keep them aside until truck is chosen again.
    truckStash = Object.fromEntries(truckKeys.filter((k) => k in next).map((k) => [k, next[k]]));
    for (const key of truckKeys) delete next[key];
  } else if ('mode' in patch && next.mode === 'truck') {
    Object.assign(next, truckStash);
    truckStash = {};
  }
  for (const key of Object.keys(next)) if (next[key] === undefined) delete next[key];
  const changed = Object.keys(patch)
    .map((key) => {
      const value = next[key];
      if (value === undefined) {
        return DEFAULTS[key]
          ? `${key} to ${DEFAULTS[key]} (the default)`
          : `${key} to unset (the default)`;
      }
      if (Array.isArray(value)) return `${key} to ${value.join(', ')}`;
      if (key === 'departure_time' && typeof value === 'number') {
        return `departure_time to ${value} (${new Date(value * 1000).toISOString()})`;
      }
      return `${key} to ${String(value)}`;
    })
    .join(', ');
  await recalculate(next, `changed ${changed} on the route map`);
}

/** The user dropped a point somewhere else: recalculate with the moved point. */
async function onDragEnd(index: number, lngLat: { lat: number; lng: number }): Promise<void> {
  if (!request) return;
  const points = pointsOf(request);
  points[index] = toCoordinate(lngLat);
  // The old address no longer belongs to the moved point; the new result brings its own.
  names[index] = undefined;
  const next: RouteRequest = {
    ...request,
    origin: points[0]!,
    destination: points[points.length - 1]!,
    ...(points.length > 2 ? { waypoints: points.slice(1, -1) } : {}),
  };
  await recalculate(next, `moved ${movedName(index, points.length)} on the route map`);
}

/**
 * Recalculates the route for `next` through the host (with show_directions, which also
 * renews the map session), redraws it and tells the model what the user did (`what`).
 */
async function recalculate(next: RouteRequest, what: string): Promise<void> {
  const seq = ++dragSeq;
  const points = pointsOf(next);
  request = next;
  renderList(points);
  drawControls();
  summaryEl.textContent = 'Recalculating the route…';
  hideStatus();
  let outcome: RouteResult | undefined;
  let failure = 'The route could not be recalculated.';
  /** Whether Directions itself said there is no route (HTTP 422), not e.g. a timeout. */
  let noRoute = false;
  try {
    const result = await app.callServerTool({ name: 'show_directions', arguments: next });
    if (seq !== dragSeq) return;
    const structured = result.structuredContent as RouteResult | undefined;
    if (!result.isError && structured?.request) outcome = structured;
    else {
      const text = errorText(result.content);
      noRoute = /\(HTTP 422\)/.test(text ?? '');
      failure = text?.replace(/^NextBillion API error \(HTTP \d+\):\s*/, '').trim() || failure;
    }
    const session = sessionOf(result._meta);
    if (session && current) {
      sdk()?.setApiKey(session.token);
      current.session = session;
    }
  } catch (error) {
    console.error(error);
    if (seq !== dragSeq) return;
  }

  let context: string;
  if (outcome) {
    names = outcome.names ?? [];
    renderList(points);
    summaryEl.textContent = summaryText(outcome);
    showWarnings(outcome);
    context =
      `New route: ${summaryText(outcome)}.` +
      (outcome.warnings?.length ? ` Warnings: ${outcome.warnings.join('; ')}.` : '');
  } else {
    // E.g. Directions rejected the point (HTTP 422, not routable). The point stays where the
    // user put it and the reason is shown; the old route no longer goes through the points,
    // so it is removed until a drag yields a route again.
    summaryEl.textContent = noRoute
      ? 'No route between these points.'
      : 'The route could not be recalculated.';
    showStatus(`⚠ ${failure}`);
    context = noRoute
      ? `No route between these points: ${failure}`
      : `The route could not be recalculated (this does not mean there is no route): ${failure}`;
  }
  if (current) {
    const route = outcome ? routeLine(outcome) : { line: [], restricted: [] };
    current.line = route.line;
    current.restricted = route.restricted;
    if (current.map.getSource(ROUTE_SOURCE)) drawRoute();
  }

  const described = points.map((p, i) => describePoint(p, i, points.length)).join('; ');
  if (app.getHostCapabilities()?.updateModelContext) {
    await app
      .updateModelContext({
        content: [
          {
            type: 'text',
            text:
              `The user ${what}. Points now: ${described}. Options now: ${optionsText(next)}. ` +
              `${context} Use these points, these options and this outcome when ` +
              'the user refers to the route on the map.',
          },
        ],
      })
      .catch((error: unknown) => console.error(error));
  }
}

/** The non-point arguments, e.g. "mode=truck, avoid=toll|highway" ("defaults" if none). */
function optionsText(req: RouteRequest): string {
  const parts = Object.entries(req)
    .filter(([key]) => !['origin', 'destination', 'waypoints'].includes(key))
    .map(
      ([key, value]) =>
        `${key}=${Array.isArray(value) ? value.join('|') : typeof value === 'object' ? JSON.stringify(value) : String(value)}`,
    );
  return parts.length ? parts.join(', ') : 'defaults';
}

/** The text of a failed tool result. */
function errorText(content: unknown): string | undefined {
  return (content as Array<{ type?: string; text?: string }> | undefined)?.find(
    (c) => c.type === 'text' && c.text,
  )?.text;
}

/** Tells the model the user can move the points (only when the host lets the view call tools). */
function announceDragging(): void {
  if (!app.getHostCapabilities()?.updateModelContext) return;
  void app
    .updateModelContext({
      content: [
        {
          type: 'text',
          text: routeOptions
            ? 'The user can drag the start, end and stops and change the travel mode, route ' +
              'type, roads to avoid and departure time on the route map to change the route.'
            : 'The user can drag the start, end and stops on the route map to change the route.',
        },
      ],
    })
    .catch((error: unknown) => console.error(error));
}

function isRouteResult(value: unknown): value is RouteResult {
  const r = value as RouteResult;
  return (
    typeof r?.request?.origin?.latitude === 'number' &&
    typeof r.request.destination?.latitude === 'number'
  );
}

const app = new App(
  { name: 'NextBillion.ai route map', version: '1.0.0' },
  { availableDisplayModes: ['inline', 'fullscreen'] },
);
const theming = followTheme(app, setTheme);
/** Re-frames the current route; called after the host enlarges or shrinks the view. */
let refit: (() => void) | undefined;
const display = followDisplay(app, mapEl, {
  resize: () => current?.map.resize(),
  refit: () => {
    if (current) refit?.();
  },
});

app.ontoolresult = (result) => {
  if (result.isError || !isRouteResult(result.structuredContent)) {
    mapEl.style.display = 'none';
    showStatus('The route could not be calculated.');
    return;
  }
  const structured = result.structuredContent;
  // The map waits for the Web SDK, which loads in the background (see whenMapReady).
  whenMapReady(result._meta, () => render(structured, sessionOf(result._meta), result._meta));
};

app.ontoolcancelled = () => {
  mapEl.style.display = 'none';
  showStatus('The route calculation was cancelled.');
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
