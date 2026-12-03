import { LOCATION_MAP_VIEW_SCRIPT } from './generated/location-map-view.js';

/**
 * The interactive location map: an MCP Apps view (https://modelcontextprotocol.io/extensions/apps)
 * that hosts such as Claude and ChatGPT render in a sandboxed iframe next to the result of
 * `show_address` and `show_location`. It draws the matches with the NextBillion.ai Web SDK, loaded from
 * its CDN; map data comes through this server's map proxy (http/map-proxy.ts).
 *
 * The view's code lives in apps/location-map/view.ts and is bundled into
 * generated/location-map-view.ts by apps/build.mjs (run before build, test and
 * typecheck; the generated file is not committed).
 */

/** Extension identifier of MCP Apps in client and server capabilities. */
export const UI_EXTENSION_ID = 'io.modelcontextprotocol/ui';

/** MIME type of an MCP Apps HTML view. */
export const MCP_APP_MIME_TYPE = 'text/html;profile=mcp-app';

/**
 * Hosts may cache a view by URI, so a breaking change to the view or to the result shape it
 * reads gets a new URI.
 */
export const LOCATION_MAP_URI = 'ui://nextbillion/location-map-v1.html';

/** Key of the map session in a tool result's `_meta` (handed to the view, not to the model). */
export const MAP_SESSION_META_KEY = 'ai.nextbillion/mapSession';

/** Origin of the NextBillion.ai Web SDK (script and stylesheet). */
export const WEB_SDK_ORIGIN = 'https://maps-gl.nextbillion.io';
const WEB_SDK_JS = `${WEB_SDK_ORIGIN}/maps/v2/api/js`;
const WEB_SDK_CSS = `${WEB_SDK_ORIGIN}/maps/v2/api/css`;

/** `_meta.ui` of the view: the origins the host must allow in the iframe's CSP. */
export function locationMapUiMeta(origin: string): Record<string, unknown> {
  return {
    csp: {
      // Style, TileJSON, tiles, glyphs and sprites are fetched from the map proxy.
      connectDomains: [origin, WEB_SDK_ORIGIN],
      // The SDK script and stylesheet; sprite images from the proxy.
      resourceDomains: [WEB_SDK_ORIGIN, origin],
    },
    prefersBorder: true,
  };
}

export function locationMapHtml(): string {
  return mapPageHtml('NextBillion.ai location map', LOCATION_MAP_VIEW_SCRIPT);
}

/**
 * The HTML page of a map view: the Web SDK, the shared styles (light and dark theme) and
 * the view's bundled script. Elements: #map, #status, #summary (hidden while empty), #list.
 */
export function mapPageHtml(title: string, viewScript: string): string {
  const script = viewScript.replace(/<\/script/gi, '<\\/script');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>
  :root { --nb-text: #1B1C29; --nb-muted: #5C6470; --nb-popup-bg: #FFFFFF; --nb-popup-text: #1B1C29; }
  :root[data-theme="dark"] { --nb-text: #E8E9ED; --nb-muted: #A3A9B5; --nb-popup-bg: #2A2D3A; --nb-popup-text: #F1F2F5; }
  html, body { margin: 0; padding: 0; background: transparent; color: var(--nb-text); font: 14px/1.4 system-ui, -apple-system, Segoe UI, Roboto, sans-serif; }
  #map { width: 100%; height: 420px; border-radius: 8px; overflow: hidden; }
  #status { display: none; padding: 12px; color: var(--nb-muted); }
  #status.visible { display: block; }
  #list { margin: 0; padding: 6px 12px 10px 28px; }
  #list li { margin: 2px 0; cursor: pointer; }
  #list li:hover { text-decoration: underline; }
  #list .nb-item { all: unset; cursor: pointer; }
  #list .nb-item:hover { text-decoration: underline; }
  #list .nb-item:focus-visible { outline: 2px solid currentColor; outline-offset: 2px; border-radius: 2px; }
  .nb-top { font-weight: 600; }
  #summary { padding: 8px 12px 0; font-weight: 600; }
  #summary:empty { display: none; }
  /* Route options row (route map). */
  :root { --nb-line: #D9DCE3; --nb-seg: #F1F3F7; --nb-on: #0063B3; --nb-pop: #FFFFFF; }
  :root[data-theme="dark"] { --nb-line: #3A3D4A; --nb-seg: #2A2D3A; --nb-on: #2F8FE0; --nb-pop: #2A2D3A; }
  #controls:empty { display: none; }
  .nb-bar { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; padding: 10px 12px 0; }
  .nb-bar button { font: inherit; color: inherit; cursor: pointer; }
  .nb-seg { display: inline-flex; background: var(--nb-seg); border-radius: 8px; padding: 2px; }
  .nb-seg button { border: 0; background: none; padding: 4px 9px; border-radius: 6px; color: var(--nb-muted); }
  .nb-seg button.on { background: var(--nb-on); color: #fff; }
  .nb-btn { border: 1px solid var(--nb-line); background: none; border-radius: 8px; padding: 4px 10px; display: inline-flex; gap: 6px; align-items: center; }
  .nb-btn.open { border-color: var(--nb-on); }
  .nb-apply { background: var(--nb-on); border-color: var(--nb-on); color: #fff !important; }
  .nb-btn b { background: var(--nb-on); color: #fff; border-radius: 9px; padding: 0 6px; font-size: 12px; }
  .nb-pop { display: flex; flex-wrap: wrap; gap: 4px 16px; align-items: center; margin: 8px 12px 0; padding: 8px 12px; background: var(--nb-pop); border: 1px solid var(--nb-line); border-radius: 8px; }
  .nb-pop[hidden] { display: none; }
  .nb-pop label { display: inline-flex; gap: 6px; align-items: center; cursor: pointer; white-space: nowrap; }
  .nb-pop input[type=checkbox] { accent-color: var(--nb-on); margin: 0; }
  .nb-pop label:has(input:disabled) { opacity: .5; cursor: default; }
  .nb-pop hr { flex-basis: 100%; border: 0; border-top: 1px solid var(--nb-line); margin: 2px 0; }
  .nb-time input { font: inherit; color: inherit; background: none; border: 1px solid var(--nb-line); border-radius: 6px; padding: 3px 6px; color-scheme: light dark; }
  .nb-chips { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; padding: 8px 12px 0; }
  .nb-chip { background: var(--nb-seg); color: var(--nb-muted); border-radius: 12px; padding: 1px 10px; font-size: 12px; }
  .nb-hint { color: var(--nb-muted); font-size: 12px; }
  .nb-swatch { display: inline-block; width: 12px; height: 12px; border-radius: 3px; margin-right: 6px; vertical-align: -1px; opacity: .8; }
  /* Enlarged by the host: the map takes all the height the text below does not need. */
  :root[data-display="fullscreen"] body { height: var(--nb-full-height, 100vh); display: flex; flex-direction: column; overflow-y: auto; }
  :root[data-display="fullscreen"] body > * { flex: 0 0 auto; }
  :root[data-display="fullscreen"] #map { flex: 1 1 auto; height: auto; min-height: min(240px, 50vh); }
  :root[data-display="fullscreen"] #list { max-height: 30vh; overflow-y: auto; }
  /* Popup colours follow the theme (the SDK stylesheet fixes a white background). The
     :root prefix outranks the SDK rules, whose stylesheet loads after this one. */
  :root .maplibregl-popup-content { background: var(--nb-popup-bg); color: var(--nb-popup-text); padding: 8px 12px; border-radius: 6px; box-shadow: 0 2px 8px rgba(0,0,0,.25); }
  :root .maplibregl-popup-anchor-bottom .maplibregl-popup-tip, :root .maplibregl-popup-anchor-bottom-left .maplibregl-popup-tip, :root .maplibregl-popup-anchor-bottom-right .maplibregl-popup-tip { border-top-color: var(--nb-popup-bg); }
  :root .maplibregl-popup-anchor-top .maplibregl-popup-tip, :root .maplibregl-popup-anchor-top-left .maplibregl-popup-tip, :root .maplibregl-popup-anchor-top-right .maplibregl-popup-tip { border-bottom-color: var(--nb-popup-bg); }
  .nb-label .maplibregl-popup-content { padding: 2px 8px; font-size: 12px; font-weight: 600; }
  .nb-label .maplibregl-popup-tip { display: none; }
  /* Labels never take a drag or click meant for a pin underneath. */
  .nb-label, .nb-label .maplibregl-popup-content { pointer-events: none; }
  .nb-coords { opacity: .65; }
  :root .maplibregl-popup-anchor-left .maplibregl-popup-tip { border-right-color: var(--nb-popup-bg); }
  :root .maplibregl-popup-anchor-right .maplibregl-popup-tip { border-left-color: var(--nb-popup-bg); }
  :root[data-theme="dark"] .maplibregl-ctrl-attrib { background-color: rgba(42,45,58,.85); color: #C9CDD6; }
  :root[data-theme="dark"] .maplibregl-ctrl-attrib-button { filter: invert(1); }
  :root[data-theme="dark"] .maplibregl-ctrl-attrib a { color: #C9CDD6; }
</style>
</head>
<body>
<div id="map"></div>
<div id="status"></div>
<div id="summary"></div>
<ol id="list"></ol>
<!-- The SDK loads in the background (async) and its stylesheet comes after the view's
     script (a pending stylesheet would hold the script back), so the view connects to the
     host at once; the views wait for the SDK before drawing the map (sdkReady). -->
<script>
  // Records the SDK script's outcome from the start: it may fail or finish before the
  // view's script below has run (read by sdkReady in apps/shared/map-common.ts).
  addEventListener('load', (e) => { if (e.target && e.target.id === 'nb-sdk') window.__nbSdkDone = true; }, true);
  addEventListener('error', (e) => { if (e.target && e.target.id === 'nb-sdk') window.__nbSdkDone = true; }, true);
</script>
<script id="nb-sdk" async src="${WEB_SDK_JS}"></script>
<script>${script}</script>
<link rel="stylesheet" href="${WEB_SDK_CSS}">
</body>
</html>
`;
}
