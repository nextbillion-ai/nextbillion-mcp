import { ROUTE_MAP_VIEW_SCRIPT } from './generated/route-map-view.js';
import { mapPageHtml } from './location-map.js';

/**
 * The interactive route map: an MCP Apps view rendered next to the result of
 * `show_directions`. It draws the route with its start, stops and end; dragging any of
 * them asks the host to call `show_directions` again and redraws the new route. Same page,
 * theme and map proxy as the location map (location-map.ts); the view's code lives in
 * apps/route-map/view.ts.
 */

/** A breaking change to the view or to the result shape it reads gets a new URI. */
export const ROUTE_MAP_URI = 'ui://nextbillion/route-map-v1.html';

export function routeMapHtml(): string {
  return mapPageHtml('NextBillion.ai route map', ROUTE_MAP_VIEW_SCRIPT);
}
