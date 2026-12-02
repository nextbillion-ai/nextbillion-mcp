import * as z from 'zod/v4';
import { LOCATION_MAP_URI, MAP_SESSION_META_KEY } from '../../apps/location-map.js';
import {
  CoordinateSchema,
  CountryCodesSchema,
  placesFilterQuery,
  toLatLng,
} from '../shared/geo.js';
import { READ_ONLY, textResult, ToolInputError, type NbTool, type ToolResult } from '../types.js';

const Schema = z.strictObject({
  query: z
    .string()
    .min(1)
    .optional()
    .describe('Address or place name to locate (give either query or coordinate)'),
  coordinate: CoordinateSchema.optional().describe(
    'A coordinate to show; it is reverse geocoded to its address',
  ),
  near: CoordinateSchema.optional().describe('With query: rank matches around this point'),
  country_codes: CountryCodesSchema.optional(),
  limit: z
    .number()
    .int()
    .min(1)
    .max(5)
    .optional()
    .describe('With query: how many candidate matches to show (default 3)'),
  language: z.string().optional().describe('Result language as a BCP 47 tag, e.g. "en-US"'),
});

/** One location as the view and the model see it. */
export interface MappedPlace {
  label: string;
  latitude: number;
  longitude: number;
  result_type?: string;
}

export const showLocationOnMap: NbTool<typeof Schema> = {
  name: 'show_location_on_map',
  title: 'Show Location on Map',
  description:
    'Locate an address, place or coordinate and show it to the user on an interactive ' +
    'NextBillion.ai map with a marker (the top match plus up to 4 alternative candidates). ' +
    'Use when the user wants to check, verify or see where an address is. In hosts that ' +
    'cannot display interactive views it still returns the matches with full addresses and ' +
    'coordinates as text. For plain address-to-coordinates conversion without a map use ' +
    'geocode_forward. Parameters: query or coordinate {latitude, longitude} (exactly one); ' +
    'optional near {latitude, longitude} or country_codes (recommended with query), limit ' +
    '(1-5, default 3), language. Example: {"query": "1 Raffles Place, Singapore", ' +
    '"country_codes": ["SGP"]}',
  inputSchema: Schema,
  annotations: READ_ONLY,
  docs: [
    'places/geocoding/forward-geocode/forward-geocode',
    'places/geocoding/reverse-geocode/reverse-geocode',
  ],
  uiResourceUri: LOCATION_MAP_URI,
  async run(args, nb, context) {
    if ((args.query === undefined) === (args.coordinate === undefined)) {
      throw new ToolInputError('Give exactly one of `query` or `coordinate`.');
    }
    let places: MappedPlace[];
    if (args.query !== undefined) {
      const response = await nb.getJson<{ items?: unknown[] }>('/geocode', {
        q: args.query,
        ...placesFilterQuery({
          near: args.near,
          country_codes: args.country_codes,
          language: args.language,
          limit: args.limit ?? 3,
        }),
      });
      places = toPlaces(response.items);
    } else {
      const coordinate = args.coordinate!;
      const response = await nb.getJson<{ items?: unknown[] }>('/revgeocode', {
        at: toLatLng(coordinate),
        lang: args.language,
        in: args.country_codes
          ? `countryCode:${args.country_codes.map((c) => c.toUpperCase()).join(',')}`
          : undefined,
      });
      const address = toPlaces(response.items)[0];
      // The marker goes where the user asked, labelled with the nearest address.
      places = [
        {
          label: address?.label ?? `${coordinate.latitude}, ${coordinate.longitude}`,
          latitude: coordinate.latitude,
          longitude: coordinate.longitude,
          ...(address?.result_type ? { result_type: address.result_type } : {}),
        },
      ];
    }
    return mapResult(args.query, places, context);
  },
};

function toPlaces(items: unknown[] | undefined): MappedPlace[] {
  const places: MappedPlace[] = [];
  for (const raw of items ?? []) {
    const item = raw as Record<string, unknown>;
    const position = item.position as { lat?: unknown; lng?: unknown } | undefined;
    if (typeof position?.lat !== 'number' || typeof position?.lng !== 'number') continue;
    const address = item.address as { label?: unknown } | undefined;
    const label =
      (typeof address?.label === 'string' && address.label) ||
      (typeof item.title === 'string' && item.title) ||
      `${position.lat}, ${position.lng}`;
    places.push({
      label,
      latitude: position.lat,
      longitude: position.lng,
      ...(typeof item.resultType === 'string' ? { result_type: item.resultType } : {}),
    });
  }
  return places.slice(0, 5);
}

function mapResult(
  query: string | undefined,
  places: MappedPlace[],
  context: Parameters<NbTool['run']>[2],
): ToolResult {
  const ui = context?.ui ?? 'unknown';
  const lines = places.map(
    (p, i) =>
      `${i === 0 ? 'Top match' : `Alternative ${i}`}: ${p.label} (${p.latitude}, ${p.longitude})`,
  );
  let summary = places.length === 0 ? `No location found for "${query}".` : lines.join('\n');
  if (places.length > 0 && ui === 'yes') {
    summary += '\nThe user sees these locations as markers on an interactive map.';
  }
  const result = textResult(summary, { ...(query ? { query } : {}), places });
  // The map session goes in _meta: hosts hand it to the view but keep it out of the model's
  // context. Issued only to hosts that declared MCP Apps on this request (2026-07-28); a
  // 2025-era host's view lists the matches without a map.
  if (places.length > 0 && ui === 'yes' && context?.issueMapSession) {
    result._meta = { [MAP_SESSION_META_KEY]: context.issueMapSession() };
  }
  return result;
}
