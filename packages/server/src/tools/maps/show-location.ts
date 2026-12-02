import * as z from 'zod/v4';
import { LOCATION_MAP_URI } from '../../apps/location-map.js';
import { CoordinateSchema, CountryCodesSchema } from '../shared/geo.js';
import { READ_ONLY, type NbTool } from '../types.js';
import { mapResult, placeAt } from './map-view.js';

const Schema = z.strictObject({
  coordinate: CoordinateSchema.describe('The location to show'),
  country_codes: CountryCodesSchema.optional(),
  language: z.string().optional().describe('Address language as a BCP 47 tag, e.g. "en-US"'),
});

export const showLocation: NbTool<typeof Schema> = {
  name: 'show_location',
  title: 'Show Location on Map',
  description:
    'Show a coordinate to the user on an interactive NextBillion.ai map with a marker, ' +
    'labelled with its nearest address (reverse geocoding); the user can drag the marker to ' +
    'adjust it. Use when the user wants to see where a coordinate is. In hosts that cannot ' +
    'display interactive views it still returns the address and coordinate as text. For an ' +
    'address use show_address; for plain coordinate-to-address conversion without a map use ' +
    'geocode_reverse. Parameters: coordinate {latitude, longitude} (required); optional ' +
    'country_codes, language. Example: {"coordinate": {"latitude": 1.2847, "longitude": 103.8514}}',
  inputSchema: Schema,
  annotations: READ_ONLY,
  docs: ['places/geocoding/reverse-geocode/reverse-geocode'],
  uiResourceUri: LOCATION_MAP_URI,
  async run(args, nb, context) {
    const place = await placeAt(nb, args.coordinate, args);
    return mapResult([place], { emptyText: '', firstLabel: 'Location' }, context);
  },
};
