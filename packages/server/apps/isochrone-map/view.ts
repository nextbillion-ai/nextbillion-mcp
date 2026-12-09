/**
 * Browser code of the isochrone map view (see src/apps/isochrone-map.ts). Bundled by
 * apps/build.mjs into one inline script. Draws the show_isochrone result: the reachable
 * areas as nested shaded areas (innermost NextBillion.ai blue, outermost purple) around the
 * centre. The centre can be dragged and the options changed; the view then calls
 * show_isochrone again through the host, redraws the areas and tells the model.
 */
import { App, applyDocumentTheme } from '@modelcontextprotocol/ext-apps';
import {
  label,
  renderControls,
  type LabelOf,
  type OptionValues,
  type RouteOptions,
  valueText,
} from '../shared/controls.js';
import {
  NB_COLORS,
  followDisplay,
  followTheme,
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
  type NbSdk,
  type Theme,
} from '../shared/map-common.js';

interface Coordinate {
  latitude: number;
  longitude: number;
}

/** The show_isochrone arguments, as the result echoes them in `request`. */
interface IsoRequest {
  origin: Coordinate;
  contours_minutes?: number[];
  contours_meters?: number[];
  mode?: string;
  departure_time?: number;
  [option: string]: unknown;
}

interface Contour {
  contour: number;
  metric: 'time' | 'distance';
  area_km2: number;
  geometry: { type: string; coordinates: unknown };
}

interface IsoResult {
  request: IsoRequest;
  contours: Contour[];
}

/** What the tool lets the map change (`_meta`), read from its input schema. */
interface IsoOptions {
  modes: string[];
  presets: { contours_minutes: number[]; contours_meters: number[] };
  maxContours: number;
  time: string[];
}

const OPTIONS_META_KEY = 'ai.nextbillion/isochroneOptions';
const AREA_SOURCE = 'nb-iso';
const AREA_FILL = 'nb-iso-fill';
const AREA_LINE = 'nb-iso-line';
/** Values the map switches to when the user changes between time and distance. */
const METRIC_DEFAULTS = { contours_minutes: [10, 20, 30], contours_meters: [2000, 5000, 10000] };

const mapEl = document.getElementById('map') as HTMLDivElement;
const statusEl = document.getElementById('status') as HTMLDivElement;
const summaryEl = document.getElementById('summary') as HTMLDivElement;
const listEl = document.getElementById('list') as HTMLOListElement;
const controlsEl = document.createElement('div');
controlsEl.id = 'controls';
mapEl.after(controlsEl);

let current:
  | {
      map: NbMapInstance;
      marker: NbMarker;
      session: MapSession;
      theme: Theme;
      contours: Contour[];
    }
  | undefined;
let theme: Theme = 'light';
let request: IsoRequest | undefined;
let isoOptions: IsoOptions | undefined;
/** Every contour value seen in this view (presets aside), kept so unchecking one keeps it. */
const seenValues = { contours_minutes: new Set<number>(), contours_meters: new Set<number>() };
/** What the option row was last drawn from; an unchanged row is not redrawn. */
let drawnControls = '';
/** Increases with every change, so a slow recalculation cannot overwrite a newer one. */
let changeSeq = 0;

function showStatus(text: string): void {
  statusEl.textContent = text;
  statusEl.classList.add('visible');
}

function hideStatus(): void {
  statusEl.classList.remove('visible');
}

function hex(n: number): string {
  return Math.round(n).toString(16).padStart(2, '0');
}

/** Colour of contour `rank` of `count`: from the logo blue (innermost) to purple. */
function contourColor(rank: number, count: number, which: Theme): string {
  const { blue, purple } = NB_COLORS[which];
  const t = count > 1 ? rank / (count - 1) : 0;
  const mix = (i: number): number =>
    parseInt(blue.slice(i, i + 2), 16) * (1 - t) + parseInt(purple.slice(i, i + 2), 16) * t;
  return `#${hex(mix(1))}${hex(mix(3))}${hex(mix(5))}`;
}

/** km² with two decimals, or two significant digits for areas below 0.01 km². */
function formatArea(km2: number): string {
  if (km2 === 0) return '0';
  return km2 >= 0.01 ? String(Math.round(km2 * 100) / 100) : km2.toPrecision(2);
}

function contourLabel(c: { contour: number; metric: string }): string {
  return c.metric === 'time' ? `${c.contour} min` : `${c.contour} km`;
}

function metricKey(req: IsoRequest): 'contours_minutes' | 'contours_meters' {
  return req.contours_meters?.length ? 'contours_meters' : 'contours_minutes';
}

function summaryText(result: IsoResult): string {
  if (result.contours.length === 0) return 'No reachable area found from this point.';
  const mode = label(result.request.mode ?? 'car');
  return `Reachable within ${result.contours.map(contourLabel).join(' / ')} · ${mode}`;
}

function renderList(contours: Contour[]): void {
  listEl.replaceChildren();
  contours.forEach((c, rank) => {
    const item = document.createElement('li');
    const swatch = document.createElement('span');
    swatch.className = 'nb-swatch';
    swatch.style.background = contourColor(rank, contours.length, theme);
    // A button, so keyboard users can tab to an area and frame it with Enter or Space.
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'nb-item';
    button.append(swatch, `Within ${contourLabel(c)} · ${formatArea(c.area_km2)} km²`);
    button.addEventListener('click', () => fitTo(c));
    item.appendChild(button);
    listEl.appendChild(item);
  });
}

/** Every [lng, lat] of a Polygon or MultiPolygon. */
function positions(geometry: Contour['geometry']): Array<[number, number]> {
  const polys =
    geometry.type === 'Polygon'
      ? [geometry.coordinates as Array<Array<[number, number]>>]
      : geometry.type === 'MultiPolygon'
        ? (geometry.coordinates as Array<Array<Array<[number, number]>>>)
        : [];
  return polys.flatMap((poly) => poly[0] ?? []);
}

function fitTo(contour: Contour | undefined): void {
  if (!current) return;
  const points = contour ? positions(contour.geometry) : [];
  if (points.length === 0) {
    const c = current.marker.getLngLat();
    current.map.flyTo({ center: c, duration: 0 });
    return;
  }
  // Unwrapped around the centre, so an area crossing the 180° meridian is framed where it
  // is instead of across the whole world.
  const centre = current.marker.getLngLat().lng;
  const lngs = points.map((p) => p[0] + 360 * Math.round((centre - p[0]) / 360));
  const lats = points.map((p) => p[1]);
  current.map.fitBounds(
    [
      [Math.min(...lngs), Math.min(...lats)],
      [Math.max(...lngs), Math.max(...lats)],
    ],
    { padding: 40, duration: 0 },
  );
}

function render(result: IsoResult, session: MapSession | undefined, meta: unknown): void {
  request = result.request;
  isoOptions = optionsOf(meta);
  changeSeq++;
  hideStatus();
  current?.map.remove();
  current = undefined;
  summaryEl.textContent = summaryText(result);
  renderList(result.contours);

  const nb = sdk();
  if (!nb || !session) {
    mapEl.style.display = 'none';
    if (session) showStatus('The NextBillion.ai map could not be loaded.');
    return;
  }
  try {
    drawMap(nb, session, result);
    drawControls();
  } catch (error) {
    console.error(error);
    mapEl.style.display = 'none';
    showStatus('The NextBillion.ai map could not be loaded.');
  }
}

function optionsOf(meta: unknown): IsoOptions | undefined {
  const o = (meta as Record<string, unknown> | undefined)?.[OPTIONS_META_KEY] as
    IsoOptions | undefined;
  return o && Array.isArray(o.modes) && o.presets ? o : undefined;
}

function drawMap(nb: NbSdk, session: MapSession, result: IsoResult): void {
  mapEl.style.display = '';
  nb.setApiKey(session.token);
  const origin = result.request.origin;
  const nbmap = new nb.maps.Map({
    container: mapEl,
    style: styleFor(session, theme),
    center: { lat: origin.latitude, lng: origin.longitude },
    zoom: 11,
  });
  const map = nbmap.map;
  try {
    const draggable = Boolean(app.getHostCapabilities()?.serverTools);
    const popup = new nb.maps.Popup({ offset: popupOffsets(1), closeButton: false });
    popup.setText('Centre');
    const marker = new nb.maps.Marker({ color: NB_COLORS[theme].blue, draggable })
      .setLngLat({ lat: origin.latitude, lng: origin.longitude })
      .setPopup(popup)
      .addTo(map);
    marker.on('dragend', () => void onDragEnd(marker.getLngLat()));
    current = { map, marker, session, theme, contours: result.contours };
    if (draggable) announce();
  } catch (error) {
    map.remove();
    throw error;
  }
  // Fires for the first style and again after every theme switch (setStyle drops layers).
  map.on('style.load', () => drawAreas());
  refit = () => fitTo(current?.contours[current.contours.length - 1]);
  map.on('load', () => refit?.());
  map.on('error', () => {
    if (current && Date.now() / 1000 >= current.session.expiresAt) {
      showStatus('This map has expired. Ask again to see it.');
    }
  });
}

/** Adds the area layers to the current style, or updates their data and colours. */
function drawAreas(): void {
  if (!current) return;
  const { map, contours } = current;
  const count = contours.length;
  // Largest first, so the smaller areas are drawn on top and stay visible.
  const data = {
    type: 'FeatureCollection',
    features: contours
      .map((c, rank) => ({
        type: 'Feature',
        properties: { color: contourColor(rank, count, current!.theme) },
        geometry: c.geometry,
      }))
      .reverse(),
  };
  const source = map.getSource(AREA_SOURCE);
  if (source) {
    source.setData(data);
    return;
  }
  // Below the first label layer, so place and street names stay readable on top.
  const firstSymbol = map.getStyle()?.layers?.find((l) => l.type === 'symbol')?.id;
  map.addSource(AREA_SOURCE, { type: 'geojson', data });
  map.addLayer(
    {
      id: AREA_FILL,
      type: 'fill',
      source: AREA_SOURCE,
      paint: { 'fill-color': ['get', 'color'], 'fill-opacity': 0.2 },
    },
    firstSymbol,
  );
  map.addLayer(
    {
      id: AREA_LINE,
      type: 'line',
      source: AREA_SOURCE,
      layout: { 'line-join': 'round' },
      paint: { 'line-color': ['get', 'color'], 'line-width': 2, 'line-opacity': 0.9 },
    },
    firstSymbol,
  );
}

/** Follows the host's (or the system's) light or dark theme: page, map style, pin, areas. */
function setTheme(next: Theme): void {
  theme = next;
  applyDocumentTheme(next);
  if (!current || current.theme === next) return;
  const before = current.theme;
  recolorPin(current.marker, NB_COLORS[before].blue, NB_COLORS[next].blue);
  current.theme = next;
  renderList(current.contours);
  const session = current.session;
  if (styleFor(session, before) !== styleFor(session, next)) {
    // No style diff: a full style load cancels a still-pending one; style.load redraws.
    current.map.setStyle(styleFor(session, next), { diff: false });
  } else {
    drawAreas();
  }
}

/** JSON with object keys sorted, so the same values in another key order compare equal. */
function stableJson(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(
          Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1)),
        )
      : v,
  );
}

/** The option row: mode, time or distance, contour values, departure time. */
function drawControls(): void {
  if (!isoOptions || !request || !current || !app.getHostCapabilities()?.serverTools) {
    controlsEl.replaceChildren();
    drawnControls = '';
    return;
  }
  const key = metricKey(request);
  const chosen = request[key] ?? [];
  for (const v of chosen) seenValues[key].add(v);
  // The presets plus any value chosen in this view so far, in order.
  const values = [...new Set([...isoOptions.presets[key], ...seenValues[key]])].sort(
    (a, b) => a - b,
  );
  const options: RouteOptions = {
    choices: { mode: isoOptions.modes, metric: ['time', 'distance'] },
    multi: { [key]: values },
    multiMax: { [key]: isoOptions.maxContours },
    multiMin: { [key]: 1 },
    time: isoOptions.time,
    readOnly: [],
  };
  const labelOf: LabelOf = (k, v) => {
    if (k === 'contours_minutes') return `${v} min`;
    if (k === 'contours_meters') return `${Number(v) / 1000} km`;
    return label(String(v));
  };
  const rowValues = { ...request, metric: key === 'contours_meters' ? 'distance' : 'time' };
  // Redrawing an unchanged row would drop focus and an open, unapplied departure time.
  // Only what the row shows, in a fixed key order: the server echoes the request with its
  // keys in another order, and moving the centre does not change the row.
  const { origin: _origin, ...shown } = rowValues;
  const signature = stableJson([options, shown]);
  if (signature === drawnControls && controlsEl.childElementCount > 0) return;
  drawnControls = signature;
  renderControls(controlsEl, options, rowValues, (patch) => void onOptionsChange(patch), labelOf);
}

async function onOptionsChange(patch: OptionValues): Promise<void> {
  if (!request) return;
  const next: IsoRequest = { ...request };
  for (const [key, value] of Object.entries(patch)) {
    if (key === 'metric') {
      // Switching between time and distance starts from typical values of the other kind.
      const to = value === 'distance' ? 'contours_meters' : 'contours_minutes';
      delete next.contours_minutes;
      delete next.contours_meters;
      next[to] = METRIC_DEFAULTS[to];
    } else if (value === undefined) delete next[key];
    else next[key] = value;
  }
  const changed = Object.entries(patch)
    .map(([key, value]) =>
      value === undefined
        ? `${key} to the default`
        : `${key} to ${Array.isArray(value) ? value.join(', ') : valueText(value)}`,
    )
    .join(', ');
  // New values change the areas' size: frame the largest again.
  await recalculate(next, `changed ${changed} on the isochrone map`, true);
}

async function onDragEnd(lngLat: { lat: number; lng: number }): Promise<void> {
  if (!request) return;
  await recalculate(
    { ...request, origin: toCoordinate(lngLat) },
    'moved the centre on the isochrone map',
  );
}

/**
 * Recalculates the areas for `next` through the host (with show_isochrone, which also
 * renews the map session), redraws them and tells the model what the user did (`what`).
 */
async function recalculate(next: IsoRequest, what: string, reframe = false): Promise<void> {
  const seq = ++changeSeq;
  request = next;
  drawControls();
  summaryEl.textContent = 'Recalculating the reachable areas…';
  hideStatus();

  let outcome: IsoResult | undefined;
  let failure = 'The reachable areas could not be recalculated.';
  try {
    const result = await app.callServerTool({ name: 'show_isochrone', arguments: next });
    if (seq !== changeSeq) return;
    const structured = result.structuredContent as IsoResult | undefined;
    if (!result.isError && structured?.request) outcome = structured;
    else {
      const text = errorText(result.content);
      failure = text?.replace(/^NextBillion API error \(HTTP \d+\):\s*/, '').trim() || failure;
    }
    const session = sessionOf(result._meta);
    if (session && current) {
      sdk()?.setApiKey(session.token);
      current.session = session;
    }
  } catch (error) {
    console.error(error);
    if (seq !== changeSeq) return;
  }

  let context: string;
  if (outcome) {
    request = outcome.request;
    summaryEl.textContent = summaryText(outcome);
    renderList(outcome.contours);
    context =
      'New areas: ' +
      (outcome.contours.length
        ? outcome.contours
            .map((c) => `within ${contourLabel(c)} ${formatArea(c.area_km2)} km²`)
            .join('; ')
        : 'none found') +
      '.';
  } else {
    // The centre stays where the user put it and the reason is shown; the old areas no
    // longer belong to it, so they are removed until a change yields areas again.
    summaryEl.textContent = 'The reachable areas could not be recalculated.';
    renderList([]);
    showStatus(`⚠ ${failure}`);
    context = `The areas could not be recalculated: ${failure}`;
  }
  if (current) {
    current.contours = outcome?.contours ?? [];
    if (current.map.getSource(AREA_SOURCE)) drawAreas();
    if (reframe && outcome?.contours.length) refit?.();
  }
  drawControls();

  if (app.getHostCapabilities()?.updateModelContext) {
    const { origin, ...options } = next;
    await app
      .updateModelContext({
        content: [
          {
            type: 'text',
            text:
              `The user ${what}. Centre now: (${origin.latitude}, ${origin.longitude}). ` +
              `Options now: ${JSON.stringify(options)}. ${context} Use this centre, these ` +
              'options and this outcome when the user refers to the areas on the map.',
          },
        ],
      })
      .catch((error: unknown) => console.error(error));
  }
}

function errorText(content: unknown): string | undefined {
  return (content as Array<{ type?: string; text?: string }> | undefined)?.find(
    (c) => c.type === 'text' && c.text,
  )?.text;
}

/** Tells the model what the user can change (only when the host lets the view call tools). */
function announce(): void {
  if (!app.getHostCapabilities()?.updateModelContext) return;
  void app
    .updateModelContext({
      content: [
        {
          type: 'text',
          text: isoOptions
            ? 'The user can drag the centre and change the travel mode, time or distance ' +
              'values and departure time on the isochrone map to recalculate the areas.'
            : 'The user can drag the centre on the isochrone map to recalculate the areas.',
        },
      ],
    })
    .catch((error: unknown) => console.error(error));
}

function isIsoResult(value: unknown): value is IsoResult {
  const r = value as IsoResult;
  return typeof r?.request?.origin?.latitude === 'number' && Array.isArray(r.contours);
}

const app = new App(
  { name: 'NextBillion.ai isochrone map', version: '1.0.0' },
  { availableDisplayModes: ['inline', 'fullscreen'] },
);
const theming = followTheme(app, setTheme);
/** Re-frames the current areas; called after the host enlarges or shrinks the view. */
let refit: (() => void) | undefined;
const display = followDisplay(app, mapEl, {
  resize: () => current?.map.resize(),
  refit: () => {
    if (current) refit?.();
  },
});

app.ontoolresult = (result) => {
  if (result.isError || !isIsoResult(result.structuredContent)) {
    mapEl.style.display = 'none';
    showStatus('The reachable areas could not be calculated.');
    return;
  }
  const structured = result.structuredContent;
  // The map waits for the Web SDK, which loads in the background (see whenMapReady).
  whenMapReady(result._meta, () => render(structured, sessionOf(result._meta), result._meta));
};

app.ontoolcancelled = () => {
  mapEl.style.display = 'none';
  showStatus('The calculation was cancelled.');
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
