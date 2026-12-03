import * as z from 'zod/v4';
import { MAP_SESSION_META_KEY } from '../../apps/location-map.js';
import { PLACES_MAP_URI } from '../../apps/places-map.js';
import { distance } from '../../geo/measure.js';
import type { NbClient } from '../../nbclient/client.js';
import { placeBrowse } from '../places/place-browse.js';
import {
  CoordinateSchema,
  CountryCodesSchema,
  PlacesFilterShape,
  placesFilterQuery,
  type Coordinate,
} from '../shared/geo.js';
import { READ_ONLY, textResult, ToolInputError, type NbTool } from '../types.js';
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
    'Search for places, points of interest and businesses and show them to the user on an ' +
    'interactive NextBillion.ai map as numbered pins with a list (name, address, distance); ' +
    'the user can click one for details or drag the centre to search again there. Give either ' +
    'a free-text query (e.g. "coffee", searched with Discover like place_search) or ' +
    'categories (browsed like place_browse), and a centre: near coordinates, or near_address ' +
    'to geocode an address in the same call (no separate geocode_forward needed). Returns ' +
    'every place with its address, coordinates and distance as text in every host. Use ' +
    'place_search or place_browse for results without a map. Parameters: query or ' +
    'categories (one of them); near {latitude, longitude} or near_address (recommended); ' +
    `optional radius_m, country_codes, limit (1-${MAX_LIMIT}, default ${DEFAULT_LIMIT}), ` +
    'language. Example: {"query": "coffee", "near_address": "1 Raffles Place, Singapore", ' +
    '"radius_m": 1000}',
  inputSchema: Schema,
  annotations: READ_ONLY,
  docs: [
    'places/search/search-places-api/discover-api',
    'places/search/search-places-api/browse-api',
  ],
  uiResourceUri: PLACES_MAP_URI,
  async run(args: Args, nb, context) {
    const query = args.query?.trim() || undefined;
    if (query && args.categories?.length) {
      throw new ToolInputError(
        'Provide either `query` or `categories`, not both (put the category in the query, e.g. "vegan restaurant").',
      );
    }
    if (!query && !args.categories?.length) {
      throw new ToolInputError(
        'Provide `query` (what to search for) or `categories` (what to browse).',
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
    // The request as the view re-sends it after the centre moves: always coordinates.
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
      places.forEach((p, i) => {
        const details = [
          p.address,
          `(${p.latitude}, ${p.longitude})`,
          p.distance_m !== undefined ? formatDistance(p.distance_m) : undefined,
          p.categories?.length ? p.categories.join(', ') : undefined,
          p.phone,
          p.website,
        ].filter(Boolean);
        lines.push(`${i + 1}. ${p.title} — ${details.join(' · ')}`);
      });
    }
    const ui = context?.ui ?? 'unknown';
    if (ui === 'yes' && places.length > 0) {
      lines.push(
        near
          ? 'The user sees these places as numbered pins on an interactive map and can drag the centre to search again there.'
          : 'The user sees these places as numbered pins on an interactive map.',
      );
    } else if (ui === 'yes' && near) {
      lines.push('The user sees the centre on an interactive map and can drag it to search again.');
    }

    const result = textResult(lines.join('\n'), {
      request,
      ...(near ? { centre: { ...near, ...(centreLabel ? { label: centreLabel } : {}) } } : {}),
      places,
    });
    // As in map-view.ts: the map session goes in _meta (to the view, not the model), withheld
    // only from hosts that declared capabilities without MCP Apps. A centre with no places
    // still gets a map, so the user can drag it somewhere else.
    if ((places.length > 0 || near) && ui !== 'no' && context?.issueMapSession) {
      result._meta = { [MAP_SESSION_META_KEY]: context.issueMapSession() };
    }
    return result;
  },
};
