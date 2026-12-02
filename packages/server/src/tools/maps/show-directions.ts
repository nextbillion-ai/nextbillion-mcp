import * as z from 'zod/v4';
import { MAP_SESSION_META_KEY } from '../../apps/location-map.js';
import { ROUTE_MAP_URI } from '../../apps/route-map.js';
import { AVOID_VALUES } from '../routing/directions.js';
import { CoordinateSchema, toLatLng, toLatLngList, type Coordinate } from '../shared/geo.js';
import { READ_ONLY, textResult, type NbTool } from '../types.js';

/** Waypoints the map can show and the user can drag; directions itself accepts 200. */
const MAX_WAYPOINTS = 25;

const Schema = z.strictObject({
  origin: CoordinateSchema.describe('Route start (a routable land location)'),
  destination: CoordinateSchema.describe('Route end (a routable land location)'),
  waypoints: z
    .array(CoordinateSchema)
    .max(MAX_WAYPOINTS)
    .optional()
    .describe(`Intermediate stops visited in order (max ${MAX_WAYPOINTS})`),
  mode: z
    .enum(['car', 'truck', 'motorcycle', 'bike', 'walk'])
    .optional()
    .describe('Travel mode (default car)'),
  route_type: z
    .enum(['fastest', 'shortest'])
    .optional()
    .describe('Optimization objective (default fastest)'),
  avoid: z
    .array(z.enum(AVOID_VALUES))
    .optional()
    .describe('Road features to avoid when alternatives exist'),
  departure_time: z
    .number()
    .int()
    .optional()
    .describe('Departure as a UNIX timestamp in seconds, for typical-traffic routing'),
});

type Args = z.output<typeof Schema>;

interface Leg {
  distance_m: number;
  duration_s: number;
}

function km(meters: number): string {
  return `${(meters / 1000).toFixed(1)} km`;
}

function minutes(seconds: number): string {
  return `~${Math.round(seconds / 60)} min`;
}

function point(c: Coordinate): string {
  return `(${c.latitude}, ${c.longitude})`;
}

export const showDirections: NbTool<typeof Schema> = {
  name: 'show_directions',
  title: 'Show Directions on Map',
  description:
    'Calculate a route and show it to the user on an interactive NextBillion.ai map: the ' +
    'route line with its start, end and intermediate stops. The user can drag any of these ' +
    'points; the route is then recalculated and redrawn, and the new route is reported back. ' +
    'Use when the user wants to see or adjust a route. Returns the total and per-leg distance ' +
    'and duration as text in every host. For route data without a map (alternatives, truck ' +
    'options, turn-by-turn steps, up to 200 waypoints) use directions; for a static image ' +
    'use static_route_map. Parameters: origin, destination {latitude, longitude} (required); ' +
    `optional waypoints (max ${MAX_WAYPOINTS}), mode (car | truck | motorcycle | bike | walk), ` +
    'route_type (fastest | shortest), avoid, departure_time. Example: {"origin": {"latitude": ' +
    '1.2847, "longitude": 103.8514}, "destination": {"latitude": 1.3644, "longitude": ' +
    '103.9915}, "waypoints": [{"latitude": 1.3008, "longitude": 103.8559}]}',
  inputSchema: Schema,
  annotations: READ_ONLY,
  docs: ['routing/directions-api/directions-api'],
  uiResourceUri: ROUTE_MAP_URI,
  async run(args: Args, nb, context) {
    const waypoints = args.waypoints ?? [];
    const response = await nb.postJson<{ routes?: Array<Record<string, unknown>> }>(
      '/directions/json',
      { option: 'flexible' },
      {
        origin: toLatLng(args.origin),
        destination: toLatLng(args.destination),
        waypoints: waypoints.length ? toLatLngList(waypoints) : undefined,
        mode: args.mode,
        route_type: args.route_type,
        avoid: args.avoid?.length ? args.avoid.join('|') : undefined,
        departure_time: args.departure_time,
        geometry: 'polyline',
      },
    );
    const route = response.routes?.[0];
    const distance = typeof route?.distance === 'number' ? route.distance : undefined;
    const duration = typeof route?.duration === 'number' ? route.duration : undefined;
    const geometry = typeof route?.geometry === 'string' ? route.geometry : undefined;
    const legs: Leg[] = [];
    for (const raw of Array.isArray(route?.legs) ? route.legs : []) {
      const leg = raw as { distance?: { value?: unknown }; duration?: { value?: unknown } };
      const d = leg.distance?.value ?? (raw as { distance?: unknown }).distance;
      const t = leg.duration?.value ?? (raw as { duration?: unknown }).duration;
      if (typeof d === 'number' && typeof t === 'number')
        legs.push({ distance_m: d, duration_s: t });
    }

    const mode = args.mode ?? 'car';
    const lines: string[] = [];
    if (distance !== undefined && duration !== undefined && geometry) {
      lines.push(`Route (${mode}): ${km(distance)}, ${minutes(duration)}`);
    } else {
      lines.push('No route found between these points.');
    }
    lines.push(`Start: ${point(args.origin)}`);
    waypoints.forEach((w, i) => lines.push(`Stop ${i + 1}: ${point(w)}`));
    lines.push(`End: ${point(args.destination)}`);
    if (legs.length > 1) {
      lines.push(
        'Legs: ' +
          legs.map((l, i) => `${i + 1}) ${km(l.distance_m)}, ${minutes(l.duration_s)}`).join('; '),
      );
    }
    const ui = context?.ui ?? 'unknown';
    if (geometry && ui === 'yes') {
      lines.push(
        'The user sees this route on an interactive map and can drag the start, end and stops to change it.',
      );
    }

    const result = textResult(lines.join('\n'), {
      // The request as the view re-sends it after a drag (with the moved points).
      request: args,
      ...(distance !== undefined ? { distance_m: distance } : {}),
      ...(duration !== undefined ? { duration_s: duration } : {}),
      legs,
      ...(geometry ? { geometry, geometry_format: 'polyline' } : {}),
    });
    // As in map-view.ts: the map session goes in _meta (to the view, not the model), withheld
    // only from hosts that declared capabilities without MCP Apps.
    if (ui !== 'no' && context?.issueMapSession) {
      result._meta = { [MAP_SESSION_META_KEY]: context.issueMapSession() };
    }
    return result;
  },
};
