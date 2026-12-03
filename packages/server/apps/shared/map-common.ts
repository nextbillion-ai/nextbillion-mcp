/**
 * Browser code shared by the map views (apps/location-map, apps/route-map): the parts of
 * the NextBillion.ai Web SDK they use, map sessions, pins and popups, and the light/dark
 * theme.
 */

import type { App, McpUiHostContext } from '@modelcontextprotocol/ext-apps';

export const MAP_SESSION_META_KEY = 'ai.nextbillion/mapSession';

export type Theme = 'light' | 'dark';

/** NextBillion.ai logo colours, a little lighter on the dark map so they stand out. */
export const NB_COLORS: Record<Theme, { blue: string; purple: string }> = {
  light: { blue: '#0063B3', purple: '#8E5CAC' },
  dark: { blue: '#2F8FE0', purple: '#A57CC4' },
};

export interface MapSession {
  token: string;
  styleUrl: string;
  /** NextBillion.ai's dark map style (absent from sessions of servers before 0.6.2). */
  darkStyleUrl?: string;
  expiresAt: number;
}

/** The parts of the Web SDK (a MapLibre wrapper) the views use. */
export interface NbSdk {
  setApiKey(key: string): void;
  maps: {
    Map: new (options: Record<string, unknown>) => { map: NbMapInstance };
    Marker: new (options?: Record<string, unknown>) => NbMarker;
    Popup: new (options?: Record<string, unknown>) => NbPopup;
  };
}
export interface NbMapInstance {
  on(event: string, cb: (e?: unknown) => void): void;
  setStyle(style: string, options?: { diff?: boolean }): void;
  fitBounds(bounds: [[number, number], [number, number]], options?: Record<string, unknown>): void;
  flyTo(options: Record<string, unknown>): void;
  remove(): void;
  resize(): void;
  getStyle(): { layers?: Array<{ id: string; type: string }> } | undefined;
  getSource(id: string): { setData(data: unknown): void } | undefined;
  addSource(id: string, source: Record<string, unknown>): void;
  addLayer(layer: Record<string, unknown>, beforeId?: string): void;
  getLayer(id: string): unknown;
  setPaintProperty(layer: string, name: string, value: unknown): void;
}
export interface NbMarker {
  setLngLat(lngLat: { lat: number; lng: number }): NbMarker;
  getLngLat(): { lat: number; lng: number };
  on(event: string, cb: () => void): NbMarker;
  setPopup(popup: NbPopup): NbMarker;
  addTo(map: NbMapInstance): NbMarker;
  togglePopup(): NbMarker;
  getPopup(): NbPopup | undefined;
  getElement(): HTMLElement;
  remove(): void;
}
export interface NbPopup {
  setText(text: string): NbPopup;
  setDOMContent(node: Node): NbPopup;
  setLngLat(lngLat: { lat: number; lng: number }): NbPopup;
  addTo(map: NbMapInstance): NbPopup;
  getElement(): HTMLElement;
  isOpen(): boolean;
}

/**
 * Shows the popup of `markers[index]` and closes the others. togglePopup alone would close
 * a popup that is already open (the top match's popup opens with the map).
 */
export function showOnlyPopup(markers: NbMarker[], index: number): void {
  markers.forEach((marker, i) => {
    const open = marker.getPopup()?.isOpen() ?? false;
    if (open !== (i === index)) marker.togglePopup();
  });
}

export function sdk(): NbSdk | undefined {
  return (window as unknown as { nextbillion?: NbSdk }).nextbillion;
}

/** How long a view waits for the Web SDK before showing the result without a map. */
const SDK_WAIT_MS = 30_000;

/**
 * The Web SDK once its script (`<script id="nb-sdk" async>` in the page) has run, or
 * undefined when it failed or took longer than SDK_WAIT_MS. The script loads in the
 * background so the view can answer the host's initialisation at once: hosts give a view
 * a few seconds for that (ChatGPT 5 s), and the SDK is large.
 */
let sdkPromise: Promise<NbSdk | undefined> | undefined;
export function sdkReady(): Promise<NbSdk | undefined> {
  sdkPromise ??= new Promise((resolve) => {
    const loaded = sdk();
    const script = document.getElementById('nb-sdk');
    // __nbSdkDone: set by the page's early listener once the script loaded or failed, which
    // can happen before this runs.
    const done0 = (window as unknown as { __nbSdkDone?: boolean }).__nbSdkDone;
    if (loaded || !script || done0) {
      resolve(loaded);
      return;
    }
    const done = (): void => resolve(sdk());
    script.addEventListener('load', done, { once: true });
    script.addEventListener('error', done, { once: true });
    setTimeout(done, SDK_WAIT_MS);
    // It may have finished between the check above and attaching the listeners.
    if (sdk()) done();
  });
  return sdkPromise;
}
// Start listening at page start-up, before any tool result arrives.
void sdkReady();

/**
 * Runs `draw` once a map can be drawn for a result with this `_meta`: at once when the SDK
 * is there or the result has no map session (text only), else when the SDK has loaded.
 */
export function whenMapReady(meta: unknown, draw: () => void): void {
  if (!sessionOf(meta) || sdk()) draw();
  else void sdkReady().then(draw);
}

export function isSession(value: unknown): value is MapSession {
  const s = value as MapSession;
  return (
    typeof s?.token === 'string' &&
    typeof s.styleUrl === 'string' &&
    typeof s.expiresAt === 'number'
  );
}

/** The map session a tool result carries in `_meta`, if any. */
export function sessionOf(meta: unknown): MapSession | undefined {
  const session = (meta as Record<string, unknown> | undefined)?.[MAP_SESSION_META_KEY];
  return isSession(session) ? session : undefined;
}

export function styleFor(session: MapSession, theme: Theme): string {
  return theme === 'dark' && session.darkStyleUrl ? session.darkStyleUrl : session.styleUrl;
}

/** Size of the SDK's default pin at scale 1 (anchored at its tip), and the pin-popup gap. */
export const PIN_HEIGHT = 41;
const PIN_HALF_WIDTH = 13.5;
const POPUP_GAP = 6;

/**
 * Popup offset per anchor (the side of the popup that points at the pin): above the pin it
 * clears the whole pin plus a gap; beside or below it only needs to clear the pin's width,
 * so a popup placed beside the pin in a narrow map keeps its room.
 */
export function popupOffsets(scale: number): Record<string, [number, number]> {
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

/** The SDK pin is an SVG whose body is filled with the marker colour. */
export function recolorPin(marker: NbMarker, from: string, to: string): void {
  if (from === to) return;
  for (const el of marker.getElement().querySelectorAll(`[fill="${from}"]`)) {
    el.setAttribute('fill', to);
  }
}

/** A dragged marker's position as tool input: 6 decimals, longitude wrapped into ±180. */
export function toCoordinate(lngLat: { lat: number; lng: number }): {
  latitude: number;
  longitude: number;
} {
  // A drag across the antimeridian yields longitudes beyond ±180; tools accept [-180, 180].
  return {
    latitude: Number(lngLat.lat.toFixed(6)),
    longitude: Number((((((lngLat.lng + 180) % 360) + 360) % 360) - 180).toFixed(6)),
  };
}

const systemDark = window.matchMedia?.('(prefers-color-scheme: dark)');

/**
 * Calls `apply` with the host's theme, or the system setting while the host has not said,
 * now and on every change.
 */
export function followTheme(
  app: {
    getHostContext(): { theme?: Theme } | undefined;
    onhostcontextchanged?: ((context: { theme?: Theme }) => void) | undefined;
  },
  apply: (theme: Theme) => void,
): { connected(): void } {
  const system = (): Theme => (systemDark?.matches ? 'dark' : 'light');
  apply(system());
  systemDark?.addEventListener('change', () => {
    if (!app.getHostContext()?.theme) apply(system());
  });
  app.onhostcontextchanged = (context) => {
    if (context.theme) apply(context.theme);
  };
  return {
    connected() {
      const hostTheme = app.getHostContext()?.theme;
      if (hostTheme) apply(hostTheme);
    },
  };
}

/** How long after a display-mode switch size changes still re-frame the map (the host
 * may resize the iframe in steps, before or after it announces the new mode). */
const REFRAME_WINDOW_MS = 1000;

/**
 * Lets the map fill the host's container when the host shows the view enlarged
 * (displayMode "fullscreen"): sets `data-display` and `--nb-full-height` on <html> for the
 * page CSS. The map canvas follows the actual size of `mapEl` (a ResizeObserver: the list,
 * a warning or the host can change it at any time) through `resize`. Only a display-mode
 * switch re-frames the result (`refit`), using the final size; a size change within the
 * same mode keeps the user's camera. Chains onto any hostcontextchanged handler already
 * set (followTheme), so call it after that.
 */
export function followDisplay(
  app: App,
  mapEl: HTMLElement,
  hooks: { resize(): void; refit(): void },
): { connected(): void } {
  let mode: string | undefined;
  let reframeUntil = 0;
  new ResizeObserver(() => {
    hooks.resize();
    if (Date.now() < reframeUntil) hooks.refit();
  }).observe(mapEl);
  // Once the user moves the camera (pans or drags the map, selects a list item, uses a
  // control), their camera wins over a pending fit; a click on blank space does not.
  const cancel = (event: Event): void => {
    const target = event.target as Element | null;
    if (target?.closest?.('#map, li, button, input, select')) reframeUntil = 0;
  };
  document.addEventListener('pointerdown', cancel, { capture: true });
  document.addEventListener('keydown', cancel, { capture: true });
  mapEl.addEventListener('wheel', () => (reframeUntil = 0), { capture: true, passive: true });
  const apply = (context: McpUiHostContext | undefined): void => {
    const root = document.documentElement;
    const full = context?.displayMode === 'fullscreen';
    const dims = context?.containerDimensions;
    const height = dims && 'height' in dims ? dims.height : undefined;
    root.dataset.display = full ? 'fullscreen' : 'inline';
    if (full) root.style.setProperty('--nb-full-height', height ? `${height}px` : '100vh');
    else root.style.removeProperty('--nb-full-height');
    const next = full ? 'fullscreen' : 'inline';
    if (mode !== undefined && next !== mode) {
      reframeUntil = Date.now() + REFRAME_WINDOW_MS;
      hooks.resize();
      hooks.refit();
    }
    mode = next;
  };
  const previous = app.onhostcontextchanged;
  app.onhostcontextchanged = (context) => {
    previous?.(context);
    if ('displayMode' in context || 'containerDimensions' in context) apply(app.getHostContext());
  };
  return { connected: () => apply(app.getHostContext()) };
}
