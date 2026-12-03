import { mapPageHtml } from './location-map.js';
import { PLACES_MAP_VIEW_SCRIPT } from './generated/places-map-view.js';

/**
 * The interactive places map: an MCP Apps view rendered next to the result of
 * `show_places`. It draws the places as numbered pins around a draggable centre, with a
 * list; a pin or list row opens the place's details. Moving the centre asks the host to call
 * `show_places` again there. Same page, theme and map proxy as the location map
 * (location-map.ts); the view's code lives in apps/places-map/view.ts.
 */

/** A breaking change to the view or to the result shape it reads gets a new URI. */
export const PLACES_MAP_URI = 'ui://nextbillion/places-map-v1.html';

export function placesMapHtml(): string {
  return mapPageHtml('NextBillion.ai places map', PLACES_MAP_VIEW_SCRIPT);
}
