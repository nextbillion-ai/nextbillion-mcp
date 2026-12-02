import * as z from 'zod/v4';
import { LOCATION_MAP_URI } from '../../apps/location-map.js';
import { CoordinateSchema, CountryCodesSchema, placesFilterQuery } from '../shared/geo.js';
import { READ_ONLY, type NbTool } from '../types.js';
import { mapResult, toPlaces } from './map-view.js';

const Schema = z.strictObject({
  address: z.string().min(1).describe('The address or place name to show'),
  near: CoordinateSchema.optional().describe('Rank matches around this point'),
  country_codes: CountryCodesSchema.optional(),
  limit: z
    .number()
    .int()
    .min(1)
    .max(5)
    .optional()
    .describe('How many candidate matches to show (default 3)'),
  language: z.string().optional().describe('Result language as a BCP 47 tag, e.g. "en-US"'),
});

export const showAddress: NbTool<typeof Schema> = {
  name: 'show_address',
  title: 'Show Address on Map',
  description:
    'Geocode an address and show it to the user on an interactive NextBillion.ai map: a ' +
    'marker on the top match (which the user can drag to correct it) plus up to 4 alternative ' +
    'candidates. Use when the user wants to check, verify or see where an address is. In hosts ' +
    'that cannot display interactive views it still returns the matches with full addresses ' +
    'and coordinates as text. For a coordinate use show_location; for plain address-to-' +
    'coordinates conversion without a map use geocode_forward. Parameters: address (required); ' +
    'optional near {latitude, longitude} or country_codes (recommended), limit (1-5, default ' +
    '3), language. Example: {"address": "1 Raffles Place, Singapore", "country_codes": ["SGP"]}',
  inputSchema: Schema,
  annotations: READ_ONLY,
  docs: ['places/geocoding/forward-geocode/forward-geocode'],
  uiResourceUri: LOCATION_MAP_URI,
  async run(args, nb, context) {
    const response = await nb.getJson<{ items?: unknown[] }>('/geocode', {
      q: args.address,
      ...placesFilterQuery({
        near: args.near,
        country_codes: args.country_codes,
        language: args.language,
        limit: args.limit ?? 3,
      }),
    });
    return mapResult(
      toPlaces(response.items),
      {
        query: args.address,
        emptyText: `No location found for "${args.address}".`,
        firstLabel: 'Top match',
      },
      context,
    );
  },
};
