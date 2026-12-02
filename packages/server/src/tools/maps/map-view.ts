import { MAP_SESSION_META_KEY } from '../../apps/location-map.js';
import type { NbClient } from '../../nbclient/client.js';
import { toLatLng, type Coordinate } from '../shared/geo.js';
import { textResult, type ToolContext, type ToolResult } from '../types.js';

/**
 * Shared by show_address and show_location: both render their result in the location map
 * view (apps/location-map/view.ts) and return the same structured shape.
 */

/** One location as the view and the model see it. */
export interface MappedPlace {
  label: string;
  latitude: number;
  longitude: number;
  result_type?: string;
}

/** Places from a /geocode or /revgeocode response (at most 5). */
export function toPlaces(items: unknown[] | undefined): MappedPlace[] {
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

/**
 * The marker at exactly `coordinate`, labelled with its nearest address (or the coordinate
 * itself when there is none, e.g. at sea).
 */
export async function placeAt(
  nb: NbClient,
  coordinate: Coordinate,
  options: { language?: string; country_codes?: string[] },
): Promise<MappedPlace> {
  const response = await nb.getJson<{ items?: unknown[] }>('/revgeocode', {
    at: toLatLng(coordinate),
    lang: options.language,
    in: options.country_codes
      ? `countryCode:${options.country_codes.map((c) => c.toUpperCase()).join(',')}`
      : undefined,
  });
  const address = toPlaces(response.items)[0];
  return {
    label: address?.label ?? `${coordinate.latitude}, ${coordinate.longitude}`,
    latitude: coordinate.latitude,
    longitude: coordinate.longitude,
    ...(address?.result_type ? { result_type: address.result_type } : {}),
  };
}

/**
 * The tool result both show tools return: text for the model (complete in every host),
 * `places` for the view, and a map session in `_meta` for hosts that render views.
 */
export function mapResult(
  places: MappedPlace[],
  options: { query?: string; emptyText: string; firstLabel: string },
  context: ToolContext | undefined,
): ToolResult {
  const ui = context?.ui ?? 'unknown';
  const lines = places.map(
    (p, i) =>
      `${i === 0 ? options.firstLabel : `Alternative ${i}`}: ${p.label} (${p.latitude}, ${p.longitude})`,
  );
  let summary = places.length === 0 ? options.emptyText : lines.join('\n');
  if (places.length > 0 && ui === 'yes') {
    summary +=
      places.length > 1
        ? '\nThe user sees these locations as markers on an interactive map and can drag the top marker to adjust it.'
        : '\nThe user sees this location as a marker on an interactive map and can drag it to adjust it.';
  }
  const result = textResult(summary, {
    ...(options.query ? { query: options.query } : {}),
    places,
  });
  // The map session goes in _meta: hosts hand it to the view but keep it out of the model's
  // context. Withheld only from hosts that declared their capabilities without MCP Apps. A
  // 2025-era request carries no capabilities ('unknown'), yet such hosts do render views
  // (the Codex desktop app does), and a host that renders nothing just ignores the session.
  if (places.length > 0 && ui !== 'no' && context?.issueMapSession) {
    result._meta = { [MAP_SESSION_META_KEY]: context.issueMapSession() };
  }
  return result;
}
