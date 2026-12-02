import * as z from 'zod/v4';
import { ISOCHRONE_MAP_URI } from '../../apps/isochrone-map.js';
import { MAP_SESSION_META_KEY } from '../../apps/location-map.js';
import { areaAndPerimeter } from '../../geo/measure.js';
import type { MultiPolygonCoords } from '../../geo/types.js';
import { isochrone } from '../routing/isochrone.js';
import { CoordinateSchema, toLatLng } from '../shared/geo.js';
import { READ_ONLY, textResult, ToolInputError, type NbTool } from '../types.js';

/** Same definitions as isochrone, so the two tools cannot drift. */
const iso = isochrone.inputSchema.shape;

const DEFAULT_MINUTES = [10, 20, 30];

const Schema = z.strictObject({
  origin: CoordinateSchema.describe('Centre of the reachable area (a routable land location)'),
  contours_minutes: iso.contours_minutes.describe(
    `Travel times in minutes, one area each (max 4, max 40; default ${DEFAULT_MINUTES.join(', ')})`,
  ),
  contours_meters: iso.contours_meters,
  mode: iso.mode,
  departure_time: iso.departure_time,
});

type Args = z.output<typeof Schema>;

/** _meta key of the option controls the isochrone map draws (to the view, not the model). */
export const ISOCHRONE_OPTIONS_META_KEY = 'ai.nextbillion/isochroneOptions';

/**
 * What the map lets the user change, read from the input schema where it can be: the
 * modes, preset contour values for each measure (within the schema's limits; values the
 * model chose are added by the view) and how many contours there may be.
 */
export const ISOCHRONE_OPTIONS = {
  modes: iso.mode.unwrap().options,
  presets: {
    contours_minutes: [5, 10, 15, 20, 30, 40],
    contours_meters: [1000, 2000, 5000, 10000, 20000, 50000],
  },
  /** isochrone allows up to 4 contours (its .max(4)). */
  maxContours: 4,
  time: ['departure_time'],
};

interface Contour {
  /** Minutes (time) or kilometres (distance), as Isochrone reports it. */
  contour: number;
  metric: 'time' | 'distance';
  area_km2: number;
  geometry: { type: string; coordinates: unknown };
}

/** km² with two decimals, or two significant digits for areas below 0.01 km². */
export function formatArea(km2: number): string {
  if (km2 === 0) return '0';
  return km2 >= 0.01 ? String(Math.round(km2 * 100) / 100) : km2.toPrecision(2);
}

function contourLabel(value: number, metric: 'time' | 'distance'): string {
  return metric === 'time' ? `${value} min` : `${value} km`;
}

/** Polygon or MultiPolygon coordinates as a MultiPolygon (other geometries: none). */
function asMultiPolygon(geometry: { type?: unknown; coordinates?: unknown }): MultiPolygonCoords {
  if (geometry.type === 'Polygon') return [geometry.coordinates as MultiPolygonCoords[number]];
  if (geometry.type === 'MultiPolygon') return geometry.coordinates as MultiPolygonCoords;
  return [];
}

export const showIsochrone: NbTool<typeof Schema> = {
  name: 'show_isochrone',
  title: 'Show Isochrone on Map',
  description:
    'Calculate the areas reachable from a point within given travel times or distances and ' +
    'show them to the user on an interactive NextBillion.ai map as nested shaded areas. The ' +
    'user can drag the centre or change the travel mode, time or distance values and ' +
    'departure time; the areas are then recalculated and redrawn, and the result is reported ' +
    'back. Use when the user wants to see what is reachable from a place (delivery zones, ' +
    'catchment areas). Returns each area and its size in km² as text in every host. For the ' +
    'GeoJSON without a map (custom colours, denoise, generalize) use isochrone. Parameters: ' +
    'origin {latitude, longitude} (required); contours_minutes (up to 4 values, max 40; ' +
    `default ${DEFAULT_MINUTES.join(', ')}) or contours_meters (up to 4 values, max 60000); ` +
    'optional mode (car | truck | motorcycle | bike | walk), departure_time. Example: ' +
    '{"origin": {"latitude": 1.2847, "longitude": 103.8514}, "contours_minutes": [10, 20, 30]}',
  inputSchema: Schema,
  annotations: READ_ONLY,
  docs: ['routing/isochrone-api/isochrone-api'],
  uiResourceUri: ISOCHRONE_MAP_URI,
  async run(args: Args, nb, context) {
    if (args.contours_minutes?.length && args.contours_meters?.length) {
      throw new ToolInputError('Provide either `contours_minutes` or `contours_meters`, not both.');
    }
    const request: Args = args.contours_meters?.length
      ? args
      : {
          ...args,
          contours_minutes: args.contours_minutes?.length ? args.contours_minutes : DEFAULT_MINUTES,
        };
    const response = await nb.getJson<{ features?: unknown[] }>('/isochrone/json', {
      coordinates: toLatLng(request.origin),
      contours_minutes: request.contours_minutes?.join(','),
      contours_meters: request.contours_meters?.join(','),
      mode: request.mode,
      departure_time: request.departure_time,
      polygons: true,
    });

    const contours: Contour[] = [];
    for (const raw of Array.isArray(response.features) ? response.features : []) {
      const feature = raw as {
        properties?: { contour?: unknown; metric?: unknown };
        geometry?: { type?: unknown; coordinates?: unknown };
      };
      const value = feature.properties?.contour;
      if (typeof value !== 'number' || !feature.geometry) continue;
      const metric = feature.properties?.metric === 'distance' ? 'distance' : 'time';
      const { area } = areaAndPerimeter(asMultiPolygon(feature.geometry));
      contours.push({
        contour: value,
        metric,
        // Unrounded (to the m²), so a small area is not reported as 0.
        area_km2: Math.round(area) / 1_000_000,
        geometry: feature.geometry as Contour['geometry'],
      });
    }
    contours.sort((a, b) => a.contour - b.contour);

    const mode = request.mode ?? 'car';
    const lines: string[] = [];
    if (contours.length > 0) {
      lines.push(
        `Reachable areas (${mode}) from (${request.origin.latitude}, ${request.origin.longitude}):`,
        ...contours.map(
          (c) => `- within ${contourLabel(c.contour, c.metric)}: ${formatArea(c.area_km2)} km²`,
        ),
      );
    } else {
      lines.push('No reachable area found from this point.');
    }
    const ui = context?.ui ?? 'unknown';
    if (contours.length > 0 && ui === 'yes') {
      lines.push('The user sees these areas on an interactive map.');
    }

    const result = textResult(lines.join('\n'), {
      // The request as the view re-sends it after a change (with the moved centre).
      request,
      contours,
    });
    // As in map-view.ts: the map session goes in _meta (to the view, not the model), withheld
    // only from hosts that declared capabilities without MCP Apps.
    if (ui !== 'no' && context?.issueMapSession) {
      result._meta = {
        [MAP_SESSION_META_KEY]: context.issueMapSession(),
        [ISOCHRONE_OPTIONS_META_KEY]: ISOCHRONE_OPTIONS,
      };
    }
    return result;
  },
};
