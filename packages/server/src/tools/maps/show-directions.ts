import * as z from 'zod/v4';
import { MAP_SESSION_META_KEY } from '../../apps/location-map.js';
import { ROUTE_MAP_URI } from '../../apps/route-map.js';
import type { NbClient } from '../../nbclient/client.js';
import { AVOID_VALUES, directions } from '../routing/directions.js';
import { toPlaces } from './map-view.js';
import {
  CoordinateSchema,
  checkTruckRouteOptions,
  toLatLng,
  toLatLngList,
  type Coordinate,
} from '../shared/geo.js';
import { READ_ONLY, ToolInputError, textResult, type NbTool } from '../types.js';

/** Waypoints the map can show and the user can drag; directions itself accepts 200. */
const MAX_WAYPOINTS = 25;

/** Truck options, as in directions (same definitions, so the two tools cannot drift). */
const truck = directions.inputSchema.shape;

/** Options the map shows as read-only labels; the user changes them in the conversation. */
const TRUCK_KEYS = [
  'truck_type',
  'prefer',
  'require',
  'truck_size_cm',
  'truck_weight_kg',
  'truck_axle_load',
] as const;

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
  truck_type: truck.truck_type,
  prefer: truck.prefer,
  require: truck.require,
  truck_size_cm: truck.truck_size_cm.describe('Truck dimensions in cm (mode=truck only)'),
  truck_weight_kg: truck.truck_weight_kg.describe('Truck gross weight in kg (mode=truck only)'),
  truck_axle_load: truck.truck_axle_load.describe('Load per axle in tonnes (mode=truck only)'),
});

type Args = z.output<typeof Schema>;

/** _meta key of the option controls the route map draws (to the view, not the model). */
export const ROUTE_OPTIONS_META_KEY = 'ai.nextbillion/routeOptions';

/**
 * The editable options and their values, read from the input schema so the map's controls
 * follow it: single choices (mode, route_type), a multiple choice (avoid) and a time.
 */
export const ROUTE_OPTIONS = {
  choices: {
    mode: Schema.shape.mode.unwrap().options,
    route_type: Schema.shape.route_type.unwrap().options,
  },
  multi: { avoid: AVOID_VALUES.filter((v) => v !== 'none') },
  time: ['departure_time'],
  readOnly: [...TRUCK_KEYS],
};

interface Leg {
  distance_m: number;
  duration_s: number;
}

/** A stretch of the route geometry (vertex indices) that breaks a road restriction. */
interface RestrictedSegment {
  offset: number;
  length: number;
}

/**
 * What the route breaks: restrictions Directions relaxed to find it (honor_restrictions
 * defaults to false, e.g. a truck stop behind a weight limit) and leg warnings.
 */
function routeWarnings(route: Record<string, unknown> | undefined): {
  warnings: string[];
  segments: RestrictedSegment[];
} {
  const warnings: string[] = [];
  const segments: RestrictedSegment[] = [];
  const violations = Array.isArray(route?.restriction_violations)
    ? route.restriction_violations
    : [];
  for (const raw of violations) {
    const v = raw as Record<string, unknown>;
    const type = typeof v.type === 'string' ? v.type.replace(/_/g, ' ') : 'road restriction';
    const names = Array.isArray(v.names) ? v.names.filter((n) => typeof n === 'string') : [];
    const values =
      typeof v.limit === 'number' && typeof v.vehicle_value === 'number'
        ? ` (limit ${v.limit}, vehicle ${v.vehicle_value})`
        : '';
    warnings.push(
      `Breaks a ${type} restriction${values}${names.length ? ` on ${names.join(', ')}` : ''}`,
    );
    if (typeof v.offset === 'number' && typeof v.length === 'number') {
      segments.push({ offset: v.offset, length: v.length });
    }
  }
  const legs = Array.isArray(route?.legs) ? route.legs : [];
  legs.forEach((raw, index) => {
    const legWarnings = (raw as { warnings?: unknown }).warnings;
    for (const w of Array.isArray(legWarnings) ? legWarnings : []) {
      const title = (w as { title?: unknown }).title;
      if (typeof title === 'string' && title) {
        warnings.push(legs.length > 1 ? `Leg ${index + 1}: ${title}` : title);
      }
    }
  });
  return { warnings, segments };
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

/** How long the route waits for address lookups still pending once it is calculated. */
const NAMES_GRACE_MS = 1500;

/**
 * Starts a lookup of each point's nearest address (reverse geocoding, in parallel). `names`
 * fills in as lookups finish; undefined where none is found or the lookup fails: names are
 * a label, never a reason to fail or delay the route.
 */
function lookUpNames(
  nb: NbClient,
  points: Coordinate[],
): { names: Array<string | undefined>; done: Promise<void> } {
  const names: Array<string | undefined> = points.map(() => undefined);
  const done = Promise.all(
    points.map((p, i) =>
      nb
        .getJson<{ items?: unknown[] }>('/revgeocode', { at: toLatLng(p) })
        .then((r) => (names[i] = toPlaces(r.items)[0]?.label))
        .catch(() => undefined),
    ),
  ).then(() => undefined);
  return { names, done };
}

/** "(lat, lng)", after the point's address when it has one. */
function named(c: Coordinate, name: string | undefined): string {
  return name ? `${name} ${point(c)}` : point(c);
}

export const showDirections: NbTool<typeof Schema> = {
  name: 'show_directions',
  title: 'Show Directions on Map',
  description:
    'Calculate a route and show it to the user on an interactive NextBillion.ai map: the ' +
    'route line with its start, end and intermediate stops. The user can drag any of these ' +
    'points or change the travel mode, route type, roads to avoid and departure time; the route ' +
    'is then recalculated and redrawn, and the new route is reported back. ' +
    'Use when the user wants to see or adjust a route. Returns the total and per-leg distance ' +
    'and duration as text in every host. For route data without a map (alternatives, ' +
    'hazmat, emission class, turn-by-turn steps, up to 200 waypoints) use directions; for a static image ' +
    'use static_route_map. Parameters: origin, destination {latitude, longitude} (required); ' +
    `optional waypoints (max ${MAX_WAYPOINTS}), mode (car | truck | motorcycle | bike | walk), ` +
    'route_type (fastest | shortest), avoid, departure_time; for mode truck also truck_type ' +
    '(with prefer: "truck_route"), require, truck_size_cm, truck_weight_kg, truck_axle_load. ' +
    'Example: {"origin": {"latitude": ' +
    '1.2847, "longitude": 103.8514}, "destination": {"latitude": 1.3644, "longitude": ' +
    '103.9915}, "waypoints": [{"latitude": 1.3008, "longitude": 103.8559}]}',
  inputSchema: Schema,
  annotations: READ_ONLY,
  docs: ['routing/directions-api/directions-api'],
  uiResourceUri: ROUTE_MAP_URI,
  async run(args: Args, nb, context) {
    const waypoints = args.waypoints ?? [];
    const truckSet = TRUCK_KEYS.filter((k) => args[k] !== undefined);
    if (truckSet.length > 0 && args.mode !== 'truck') {
      throw new ToolInputError(`${truckSet.join(', ')} apply to mode: "truck" only.`);
    }
    checkTruckRouteOptions(args, 'flexible');
    // Started after the route request, so it is the first request sent.
    const routeRequest = nb.postJson<{ routes?: Array<Record<string, unknown>> }>(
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
        prefer: args.prefer,
        require: args.require,
        truck_type: args.truck_type?.length ? args.truck_type.join('|') : undefined,
        truck_size: args.truck_size_cm
          ? `${args.truck_size_cm.height},${args.truck_size_cm.width},${args.truck_size_cm.length}`
          : undefined,
        truck_weight: args.truck_weight_kg,
        truck_axle_load: args.truck_axle_load,
        geometry: 'polyline',
      },
    );
    const lookup = lookUpNames(nb, [args.origin, ...waypoints, args.destination]);
    const response = await routeRequest;
    // A stalled lookup must not hold the route: wait briefly, then use what has arrived.
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      lookup.done,
      new Promise<void>((resolve) => (timer = setTimeout(resolve, NAMES_GRACE_MS))),
    ]);
    clearTimeout(timer);
    const names = [...lookup.names];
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

    const { warnings, segments } = routeWarnings(route);
    const mode = args.mode ?? 'car';
    const lines: string[] = [];
    if (distance !== undefined && duration !== undefined && geometry) {
      lines.push(`Route (${mode}): ${km(distance)}, ${minutes(duration)}`);
    } else {
      lines.push('No route found between these points.');
    }
    lines.push(`Start: ${named(args.origin, names[0])}`);
    waypoints.forEach((w, i) => lines.push(`Stop ${i + 1}: ${named(w, names[i + 1])}`));
    lines.push(`End: ${named(args.destination, names[names.length - 1])}`);
    if (legs.length > 1) {
      lines.push(
        'Legs: ' +
          legs.map((l, i) => `${i + 1}) ${km(l.distance_m)}, ${minutes(l.duration_s)}`).join('; '),
      );
    }
    if (warnings.length > 0) {
      lines.push('Warnings:', ...warnings.map((w) => `- ${w}`));
    }
    const ui = context?.ui ?? 'unknown';
    // Whether the user can drag the points depends on the host letting the view call tools,
    // which only the view knows: it tells the model itself when dragging is available.
    if (geometry && ui === 'yes') {
      lines.push('The user sees this route on an interactive map.');
    }

    const result = textResult(lines.join('\n'), {
      // The request as the view re-sends it after a drag (with the moved points).
      request: args,
      ...(distance !== undefined ? { distance_m: distance } : {}),
      ...(duration !== undefined ? { duration_s: duration } : {}),
      // Nearest address of each point (start, stops, end); null where none was found.
      names: names.map((n) => n ?? null),
      legs,
      ...(geometry ? { geometry, geometry_format: 'polyline' } : {}),
      ...(warnings.length > 0 ? { warnings } : {}),
      ...(segments.length > 0 ? { restricted_segments: segments } : {}),
    });
    // As in map-view.ts: the map session goes in _meta (to the view, not the model), withheld
    // only from hosts that declared capabilities without MCP Apps.
    if (ui !== 'no' && context?.issueMapSession) {
      result._meta = {
        [MAP_SESSION_META_KEY]: context.issueMapSession(),
        [ROUTE_OPTIONS_META_KEY]: ROUTE_OPTIONS,
      };
    }
    return result;
  },
};
