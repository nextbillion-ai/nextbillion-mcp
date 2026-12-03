import * as z from 'zod/v4';
import { MAP_SESSION_META_KEY } from '../../apps/location-map.js';
import { PLACES_MAP_URI } from '../../apps/places-map.js';
import { distance } from '../../geo/measure.js';
import type { NbClient } from '../../nbclient/client.js';
import { NbApiError } from '../../nbclient/errors.js';
import { placeBrowse } from '../places/place-browse.js';
import {
  CoordinateSchema,
  CountryCodesSchema,
  PlacesFilterShape,
  placesFilterQuery,
  type Coordinate,
} from '../shared/geo.js';
import {
  READ_ONLY,
  textResult,
  ToolInputError,
  type NbTool,
  type ToolContext,
  type ToolResult,
} from '../types.js';
import { toPlaces } from './map-view.js';

const DEFAULT_LIMIT = 10;
/** More numbered pins than this no longer read well on a map. */
const MAX_LIMIT = 20;

const Schema = z.strictObject({
  query: z
    .string()
    .min(1)
    .optional()
    .describe('What to search for in words, e.g. "coffee", "gas station" (uses Discover)'),
  categories: placeBrowse.inputSchema.shape.categories
    .optional()
    .describe(
      'Instead of a query: category names or ids to browse, e.g. ["restaurant"] (uses Browse)',
    ),
  places: z
    .array(
      z.strictObject({
        name: z.string().min(1).optional().describe('Name to show, e.g. "Triple C Brewing"'),
        address: z
          .string()
          .min(1)
          .optional()
          .describe('Postal address; geocoded when no coordinates are given'),
        latitude: z.number().min(-90).max(90).optional(),
        longitude: z.number().min(-180).max(180).optional(),
      }),
    )
    .min(1)
    .max(MAX_LIMIT)
    .optional()
    .describe(
      `Instead of searching: places already known (e.g. from a website or an earlier answer) to show as they are, each with an address and/or latitude+longitude (max ${MAX_LIMIT})`,
    ),
  near: CoordinateSchema.optional().describe('Centre of the search'),
  near_address: z
    .string()
    .min(1)
    .optional()
    .describe('Instead of `near`: an address or place name used as the centre (geocoded first)'),
  radius_m: PlacesFilterShape.radius_m.describe(
    'Only places within this radius in meters of the centre (needs `near` or `near_address`)',
  ),
  country_codes: CountryCodesSchema.optional().describe(
    'Countries (ISO 3166-1 alpha-3) to search in and to geocode `near_address` in; with `radius_m` only the geocoding uses them. Recommended with `near_address`.',
  ),
  limit: z
    .number()
    .int()
    .min(1)
    .max(MAX_LIMIT)
    .optional()
    .describe(`How many places to show (1-${MAX_LIMIT}, default ${DEFAULT_LIMIT})`),
  language: PlacesFilterShape.language,
});

type Args = z.output<typeof Schema>;

/** One place as the view and the model see it. */
export interface FoundPlace {
  id?: string;
  title: string;
  address?: string;
  latitude: number;
  longitude: number;
  /** Straight-line distance from the centre, when there is one. */
  distance_m?: number;
  categories?: string[];
  phone?: string;
  website?: string;
}

/** The first value of one kind of contact (phone, www, ...) across a place's contacts. */
function firstContact(contacts: unknown, kind: string): string | undefined {
  if (!Array.isArray(contacts)) return undefined;
  for (const entry of contacts) {
    const values = (entry as Record<string, unknown>)?.[kind];
    if (!Array.isArray(values)) continue;
    const value = (values[0] as { value?: unknown } | undefined)?.value;
    if (typeof value === 'string' && value) return value;
  }
  return undefined;
}

/** Places from a /discover or /browse response. */
export function toFoundPlaces(items: unknown, centre: Coordinate | undefined): FoundPlace[] {
  const places: FoundPlace[] = [];
  for (const raw of Array.isArray(items) ? items : []) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as Record<string, unknown>;
    const position = item.position as { lat?: unknown; lng?: unknown } | undefined;
    if (typeof position?.lat !== 'number' || typeof position?.lng !== 'number') continue;
    const address = (item.address as { label?: unknown } | undefined)?.label;
    const title =
      (typeof item.title === 'string' && item.title) ||
      (typeof address === 'string' && address) ||
      `${position.lat}, ${position.lng}`;
    const categories = Array.isArray(item.categories)
      ? item.categories
          .map((c) => (c as { name?: unknown })?.name)
          .filter((n): n is string => typeof n === 'string' && n.length > 0)
      : [];
    let distanceM = typeof item.distance === 'number' ? item.distance : undefined;
    if (distanceM === undefined && centre) {
      distanceM = Math.round(
        distance([centre.longitude, centre.latitude], [position.lng, position.lat]),
      );
    }
    const phone =
      firstContact(item.contacts, 'phone') ??
      firstContact(item.contacts, 'mobile') ??
      firstContact(item.contacts, 'tollFree');
    const website = firstContact(item.contacts, 'www');
    // Places labels repeat the name first ("Cafe One, 1 Raffles Place, ..."): drop it.
    const shortAddress =
      typeof address === 'string' && address.startsWith(`${title}, `)
        ? address.slice(title.length + 2)
        : address;
    places.push({
      ...(typeof item.id === 'string' ? { id: item.id } : {}),
      title,
      ...(typeof shortAddress === 'string' && shortAddress && shortAddress !== title
        ? { address: shortAddress }
        : {}),
      latitude: position.lat,
      longitude: position.lng,
      ...(distanceM !== undefined ? { distance_m: distanceM } : {}),
      ...(categories.length ? { categories } : {}),
      ...(phone ? { phone } : {}),
      ...(website ? { website } : {}),
    });
  }
  return places;
}

/** "350 m" or "1.2 km". */
export function formatDistance(meters: number): string {
  return meters < 1000 ? `${Math.round(meters)} m` : `${(meters / 1000).toFixed(1)} km`;
}

/** The centre an address names: its top geocoding match. */
async function geocodeCentre(
  nb: NbClient,
  address: string,
  args: Args,
): Promise<{ coordinate: Coordinate; label: string }> {
  const response = await nb.getJson<{ items?: unknown[] }>('/geocode', {
    q: address,
    ...placesFilterQuery({ country_codes: args.country_codes, language: args.language, limit: 1 }),
  });
  const top = toPlaces(response.items)[0];
  if (!top) {
    throw new ToolInputError(
      `No location found for near_address "${address}". Check the address or pass \`near\` coordinates.`,
    );
  }
  return { coordinate: { latitude: top.latitude, longitude: top.longitude }, label: top.label };
}

export const showPlaces: NbTool<typeof Schema> = {
  name: 'show_places',
  title: 'Show Places on Map',
  description:
    'Show places to the user on an interactive NextBillion.ai map as numbered pins with a ' +
    'list (name, address, distance); the user can click one for details. Either search - a ' +
    'free-text query (e.g. "coffee", via Discover like place_search) or categories (like ' +
    'place_browse) around near coordinates or near_address (geocoded in the same call) - or, ' +
    'when the places are already known (from a website, the user or an earlier answer), pass ' +
    'them as places to show them as given: do not search again for places you already have. ' +
    'Returns every place with address and coordinates as text in every host. For results ' +
    'without a map use place_search or place_browse. Parameters: exactly one of query, ' +
    `categories or places [{name, address, latitude, longitude}] (max ${MAX_LIMIT}; address ` +
    'and/or latitude+longitude each); for a search near {latitude, longitude} or near_address ' +
    `(recommended), optional radius_m, limit (1-${MAX_LIMIT}, default ${DEFAULT_LIMIT}); ` +
    'optional country_codes (also for geocoding addresses), language. Example: ' +
    '{"query": "coffee", "near_address": "1 Raffles Place, Singapore", "radius_m": 1000}; or ' +
    '{"places": [{"name": "Triple C Brewing", "address": "2900 Griffith St, Charlotte, NC"}]}',
  inputSchema: Schema,
  annotations: READ_ONLY,
  docs: [
    'places/search/search-places-api/discover-api',
    'places/search/search-places-api/browse-api',
  ],
  uiResourceUri: PLACES_MAP_URI,
  async run(args: Args, nb, context) {
    if (args.places) return showGiven(args, nb, context);
    const query = args.query?.trim() || undefined;
    if (query && args.categories?.length) {
      throw new ToolInputError(
        'Provide either `query` or `categories`, not both (put the category in the query, e.g. "vegan restaurant").',
      );
    }
    if (!query && !args.categories?.length) {
      throw new ToolInputError(
        'Provide `query` (what to search for), `categories` (what to browse) or `places` (what to show).',
      );
    }
    if (args.near && args.near_address) {
      throw new ToolInputError('Provide either `near` or `near_address`, not both.');
    }
    // Checked before geocoding, so a request the search would reject costs no API call.
    if (args.radius_m !== undefined && !args.near && !args.near_address) {
      throw new ToolInputError('`radius_m` requires `near` or `near_address` as the centre.');
    }

    let centreLabel: string | undefined;
    let near = args.near;
    if (args.near_address) {
      const centre = await geocodeCentre(nb, args.near_address, args);
      near = centre.coordinate;
      centreLabel = centre.label;
    }
    // The request as searched: always coordinates.
    const { near_address: _address, ...rest } = args;
    const request: Args = {
      ...rest,
      ...(query ? { query } : {}),
      ...(near ? { near } : {}),
      limit: args.limit ?? DEFAULT_LIMIT,
    };

    const filter = placesFilterQuery({
      near,
      radius_m: request.radius_m,
      // The search takes one area filter: a radius is the narrower one. The countries still
      // steer geocoding of near_address (an address alone may match in another country).
      country_codes: request.radius_m === undefined ? request.country_codes : undefined,
      language: request.language,
      limit: request.limit,
    });
    const response = query
      ? await nb.getJson<{ items?: unknown[] }>('/discover', { q: query, ...filter })
      : await nb.getJson<{ items?: unknown[] }>('/browse', {
          categories: request.categories!.join(','),
          ...filter,
        });
    const places = toFoundPlaces(response.items, near);

    const what = query ? `"${query}"` : `categories ${request.categories!.join(', ')}`;
    const where = near
      ? ` near ${centreLabel ? `${centreLabel} ` : ''}(${near.latitude}, ${near.longitude})` +
        (request.radius_m ? ` within ${formatDistance(request.radius_m)}` : '')
      : '';
    const lines: string[] = [];
    if (places.length === 0) {
      lines.push(`No places found for ${what}${where}.`);
    } else {
      lines.push(`${places.length} place${places.length === 1 ? '' : 's'} for ${what}${where}:`);
      places.forEach((p, i) => lines.push(placeLine(p, i)));
    }
    return placesResult(lines, request, places, context);
  },
};

/**
 * The result of both modes: text for the model, `{request, places}` for the view, and a map
 * session in `_meta` when there is something to show. As in map-view.ts, the session goes
 * to the view, not the model, and is withheld only from hosts that declared capabilities
 * without MCP Apps.
 */
function placesResult(
  lines: string[],
  request: unknown,
  places: FoundPlace[],
  context: ToolContext | undefined,
): ToolResult {
  const ui = context?.ui ?? 'unknown';
  if (ui === 'yes' && places.length > 0) {
    lines.push('The user sees these places as numbered pins on an interactive map.');
  }
  const result = textResult(lines.join('\n'), { request, places });
  if (places.length > 0 && ui !== 'no' && context?.issueMapSession) {
    result._meta = { [MAP_SESSION_META_KEY]: context.issueMapSession() };
  }
  return result;
}

function placeLine(p: FoundPlace, index: number): string {
  const details = [
    p.address,
    `(${p.latitude}, ${p.longitude})`,
    p.distance_m !== undefined ? formatDistance(p.distance_m) : undefined,
    p.categories?.length ? p.categories.join(', ') : undefined,
    p.phone,
    p.website,
  ].filter(Boolean);
  return `${index + 1}. ${p.title} — ${details.join(' · ')}`;
}

/** Shows places the caller already has: coordinates as given, addresses geocoded. */
async function showGiven(
  args: Args,
  nb: NbClient,
  context: ToolContext | undefined,
): Promise<ToolResult> {
  if (args.query || args.categories?.length) {
    throw new ToolInputError(
      'Provide `places` (to show as given) or `query`/`categories` (to search), not both.',
    );
  }
  if (args.near_address || args.radius_m !== undefined || args.limit !== undefined) {
    throw new ToolInputError(
      '`near_address`, `radius_m` and `limit` apply to a search; with `places` only `near` (for distances), `country_codes` and `language` are used.',
    );
  }
  const given = args.places!;
  given.forEach((p, i) => {
    const coords = p.latitude !== undefined || p.longitude !== undefined;
    if (coords && (p.latitude === undefined || p.longitude === undefined)) {
      throw new ToolInputError(`places[${i}]: give both latitude and longitude, or neither.`);
    }
    if (!coords && !p.address) {
      throw new ToolInputError(`places[${i}]: give an address or latitude and longitude.`);
    }
  });
  const near = args.near;
  const resolved = await Promise.all(
    given.map(async (p): Promise<FoundPlace | undefined> => {
      let latitude = p.latitude;
      let longitude = p.longitude;
      let address = p.address;
      if (latitude === undefined || longitude === undefined) {
        let response: { items?: unknown[] };
        try {
          response = await nb.getJson<{ items?: unknown[] }>('/geocode', {
            q: p.address,
            ...placesFilterQuery({
              near,
              country_codes: args.country_codes,
              language: args.language,
              limit: 1,
            }),
          });
        } catch (error) {
          // An address the geocoder rejects (400) or cannot process (422) is one place not
          // found; the others still show. Key, quota and server errors fail the call.
          if (error instanceof NbApiError && (error.status === 400 || error.status === 422)) {
            return undefined;
          }
          throw error;
        }
        const top = toPlaces(response.items)[0];
        if (!top) return undefined;
        latitude = top.latitude;
        longitude = top.longitude;
        // The caller's wording, completed by the geocoder's full address when it adds detail.
        address = top.label;
      }
      const title = p.name ?? address ?? `${latitude}, ${longitude}`;
      return {
        title,
        ...(address && address !== title ? { address } : {}),
        latitude,
        longitude,
        ...(near
          ? {
              distance_m: Math.round(
                distance([near.longitude, near.latitude], [longitude, latitude]),
              ),
            }
          : {}),
      };
    }),
  );
  const places = resolved.filter((p): p is FoundPlace => p !== undefined);
  const missing = given.filter((_, i) => resolved[i] === undefined);

  const lines: string[] = [];
  if (places.length === 0) lines.push('None of the given places could be located.');
  else {
    lines.push(`${places.length} place${places.length === 1 ? '' : 's'} shown:`);
    places.forEach((p, i) => lines.push(placeLine(p, i)));
  }
  if (missing.length > 0) {
    lines.push(
      `Not found (not on the map): ${missing.map((p) => `${p.name ? `${p.name}, ` : ''}${p.address}`).join('; ')}.`,
    );
  }
  return placesResult(lines, { places: given }, places, context);
}
