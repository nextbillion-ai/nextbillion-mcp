import { ISOCHRONE_MAP_VIEW_SCRIPT } from './generated/isochrone-map-view.js';
import { mapPageHtml } from './location-map.js';

/**
 * The interactive isochrone map: an MCP Apps view rendered next to the result of
 * `show_isochrone`. It draws the reachable areas as nested shaded areas around a draggable
 * centre, with an option row (mode, time or distance, contour values, departure time).
 * Moving the centre or changing an option asks the host to call `show_isochrone` again.
 * Same page, theme and map proxy as the location map (location-map.ts); the view's code
 * lives in apps/isochrone-map/view.ts.
 */

/** A breaking change to the view or to the result shape it reads gets a new URI. */
export const ISOCHRONE_MAP_URI = 'ui://nextbillion/isochrone-map-v1.html';

export function isochroneMapHtml(): string {
  return mapPageHtml('NextBillion.ai isochrone map', ISOCHRONE_MAP_VIEW_SCRIPT);
}
