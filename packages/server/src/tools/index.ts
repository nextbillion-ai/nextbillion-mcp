import type { NbTool } from './types.js';
import { autocomplete, autosuggest, geocodeForward, placeSearch } from './places/text-search.js';
import { geocodeBatch } from './places/geocode-batch.js';
import { geocodeReverse } from './places/geocode-reverse.js';
import { geocodeStructured } from './places/geocode-structured.js';
import { placeBrowse } from './places/place-browse.js';
import { placeLookup } from './places/place-lookup.js';
import { postcodeLookup } from './places/postcode-lookup.js';
import { directions } from './routing/directions.js';
import { distanceMatrix } from './routing/distance-matrix.js';
import { isochrone } from './routing/isochrone.js';
import { searchAlongRoute } from './routing/search-along-route.js';
import { staticMapImage } from './maps/static-map-image.js';
import { staticRouteMap } from './maps/static-route-map.js';
import { showAddress } from './maps/show-address.js';
import { showLocation } from './maps/show-location.js';
import { showDirections } from './maps/show-directions.js';
import { showIsochrone } from './maps/show-isochrone.js';
import { showPlaces } from './maps/show-places.js';
import { getApiParameters } from './docs/get-api-parameters.js';
import { getDocumentation } from './docs/get-documentation.js';
import { listDocumentationTopics } from './docs/list-documentation-topics.js';
import { searchDocumentation } from './docs/search-documentation.js';
import { bbox } from './geometry/bbox.js';
import { buffer } from './geometry/buffer.js';
import { centroid } from './geometry/centroid.js';
import { measure } from './geometry/measure.js';
import { nearest } from './geometry/nearest.js';
import { pointsInPolygon } from './geometry/points-in-polygon.js';
import { polygonOps } from './geometry/polygon-ops.js';

/**
 * Every tool served by this MCP server, sorted by name. The order is deliberately
 * deterministic: the 2026-07-28 revision requires list results not to vary per
 * connection, and a stable order improves client-side prompt-cache hits.
 */
export const ALL_TOOLS: ReadonlyArray<NbTool> = [
  autocomplete,
  autosuggest,
  directions,
  distanceMatrix,
  geocodeBatch,
  getApiParameters,
  getDocumentation,
  listDocumentationTopics,
  searchDocumentation,
  geocodeForward,
  geocodeReverse,
  geocodeStructured,
  isochrone,
  placeBrowse,
  placeLookup,
  placeSearch,
  postcodeLookup,
  searchAlongRoute,
  showAddress,
  showLocation,
  showDirections,
  showIsochrone,
  showPlaces,
  staticMapImage,
  staticRouteMap,
  bbox,
  buffer,
  centroid,
  measure,
  nearest,
  pointsInPolygon,
  polygonOps,
].sort((a, b) => a.name.localeCompare(b.name));
