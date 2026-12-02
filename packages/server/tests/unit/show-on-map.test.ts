import { describe, expect, it } from 'vitest';
import { uiSupport } from '../../src/core/server.js';
import { showAddress } from '../../src/tools/maps/show-address.js';
import { ROUTE_OPTIONS, showDirections } from '../../src/tools/maps/show-directions.js';
import {
  formatArea,
  ISOCHRONE_OPTIONS,
  showIsochrone,
} from '../../src/tools/maps/show-isochrone.js';
import { showLocation } from '../../src/tools/maps/show-location.js';
import { NbClient } from '../../src/nbclient/client.js';
import { fakeNbClient } from '../helpers/fake-fetch.js';

const SESSION = {
  token: 't',
  styleUrl: 'https://mcp.test/map-proxy/maps/streets/style.json',
  darkStyleUrl: 'https://mcp.test/map-proxy/maps/dark/style.json',
  expiresAt: 1,
};

describe('show_address', () => {
  it('geocodes an address with three candidates by default', async () => {
    const { nb, requests } = fakeNbClient({
      responses: [
        {
          body: { items: [{ title: 'A', position: { lat: 1, lng: 2 } }, { title: 'no position' }] },
        },
      ],
    });
    const result = await showAddress.run({ address: 'A street', country_codes: ['sgp'] }, nb, {
      ui: 'yes',
      issueMapSession: () => SESSION,
    });
    expect(requests[0]!.url.pathname).toBe('/geocode');
    expect(Object.fromEntries(requests[0]!.url.searchParams)).toMatchObject({
      q: 'A street',
      in: 'countryCode:SGP',
      limit: '3',
    });
    expect(result.structuredContent).toEqual({
      query: 'A street',
      places: [{ label: 'A', latitude: 1, longitude: 2 }],
    });
    expect((result.content[0] as { text: string }).text).toContain('can drag it');
    expect(result._meta).toEqual({ 'ai.nextbillion/mapSession': SESSION });
  });

  it('needs an address', async () => {
    expect(showAddress.inputSchema.safeParse({}).success).toBe(false);
    expect(
      showAddress.inputSchema.safeParse({ coordinate: { latitude: 1, longitude: 2 } }).success,
    ).toBe(false);
  });

  it('reports no match without a map session', async () => {
    const { nb } = fakeNbClient({ responses: [{ body: { items: [] } }] });
    const result = await showAddress.run({ address: 'nowhere' }, nb, {
      ui: 'yes',
      issueMapSession: () => SESSION,
    });
    expect((result.content[0] as { text: string }).text).toContain('No location found');
    expect(result._meta).toBeUndefined();
  });

  it('withholds the map session only from hosts that declared no MCP Apps', async () => {
    const { nb } = fakeNbClient({
      responses: [
        { body: { items: [{ title: 'A', position: { lat: 1, lng: 2 } }] } },
        { body: { items: [{ title: 'A', position: { lat: 1, lng: 2 } }] } },
      ],
    });
    const declaredNo = await showAddress.run({ address: 'A' }, nb, {
      ui: 'no',
      issueMapSession: () => SESSION,
    });
    expect(declaredNo._meta).toBeUndefined();
    // A 2025-era request ('unknown'): the session goes to the view, but the model is not
    // told that the user sees a map.
    const unknown = await showAddress.run({ address: 'A' }, nb, {
      ui: 'unknown',
      issueMapSession: () => SESSION,
    });
    expect(unknown._meta).toEqual({ 'ai.nextbillion/mapSession': SESSION });
    for (const result of [declaredNo, unknown]) {
      expect((result.content[0] as { text: string }).text).not.toContain('map');
    }
  });
});

describe('show_location', () => {
  it('marks the coordinate where it is, labelled with the nearest address', async () => {
    const { nb, requests } = fakeNbClient({
      responses: [
        {
          body: {
            items: [{ position: { lat: 1.1, lng: 2.1 }, address: { label: 'Nearby St 1' } }],
          },
        },
      ],
    });
    const result = await showLocation.run(
      { coordinate: { latitude: 1, longitude: 2 }, language: 'en-US' },
      nb,
      { ui: 'yes', issueMapSession: () => SESSION },
    );
    expect(requests[0]!.url.pathname).toBe('/revgeocode');
    expect(requests[0]!.url.searchParams.get('at')).toBe('1,2');
    expect(requests[0]!.url.searchParams.get('lang')).toBe('en-US');
    expect(result.structuredContent).toEqual({
      places: [{ label: 'Nearby St 1', latitude: 1, longitude: 2 }],
    });
    expect((result.content[0] as { text: string }).text).toMatch(
      /^Location: Nearby St 1 \(1, 2\)\nThe user sees this location as a marker on an interactive map and can drag it/,
    );
    expect(result._meta).toEqual({ 'ai.nextbillion/mapSession': SESSION });
  });

  it('labels a spot without an address with its coordinate', async () => {
    const { nb } = fakeNbClient({ responses: [{ body: { items: [] } }] });
    const result = await showLocation.run({ coordinate: { latitude: 1, longitude: 2 } }, nb);
    expect(result.structuredContent).toEqual({
      places: [{ label: '1, 2', latitude: 1, longitude: 2 }],
    });
    expect(result._meta).toBeUndefined(); // no context: no map session
  });
});

describe('uiSupport', () => {
  const ui = {
    extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } },
  };
  const envelope = (caps: unknown) => ({
    mcpReq: { envelope: { 'io.modelcontextprotocol/clientCapabilities': caps } },
  });

  it('reads the per-request envelope first, then initialisation, else unknown', () => {
    expect(uiSupport(envelope(ui), undefined)).toBe('yes');
    expect(uiSupport(envelope({}), ui)).toBe('no');
    expect(uiSupport({ mcpReq: {} }, ui)).toBe('yes');
    expect(uiSupport({ mcpReq: {} }, {})).toBe('no');
    expect(uiSupport({ mcpReq: {} }, undefined)).toBe('unknown');
    expect(
      uiSupport(
        envelope({ extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/other'] } } }),
        undefined,
      ),
    ).toBe('no');
  });
});

describe('describeHandshake', () => {
  it('logs who connects, with which revision, and whether it renders views', async () => {
    const { describeHandshake } = await import('../../src/http/client-log.js');
    expect(
      describeHandshake({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-11-25',
          clientInfo: { name: 'claude-ai', version: '0.1.0' },
          capabilities: { extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: [] } } },
        },
      }),
    ).toBe('client handshake: initialize client=claude-ai/0.1.0 protocol=2025-11-25 mcp_apps=yes');
    expect(
      describeHandshake({
        method: 'server/discover',
        params: {
          _meta: {
            'io.modelcontextprotocol/clientInfo': { name: 'evil\nname', version: 'x' },
            'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          },
        },
      }),
    ).toBe('client handshake: server/discover client=evil?name/x protocol=2026-07-28 mcp_apps=no');
    expect(describeHandshake({ method: 'tools/call', params: {} })).toBeUndefined();
    expect(describeHandshake(undefined)).toBeUndefined();
  });
});

describe('show_directions', () => {
  const ROUTE = {
    routes: [
      {
        distance: 12345,
        duration: 1260,
        geometry: '_p~iF~ps|U_ulLnnqC_mqNvxq`@',
        legs: [
          { distance: { value: 5000 }, duration: { value: 600 } },
          { distance: { value: 7345 }, duration: { value: 660 } },
        ],
      },
    ],
  };
  const ARGS = {
    origin: { latitude: 1.28, longitude: 103.85 },
    destination: { latitude: 1.36, longitude: 103.99 },
    waypoints: [{ latitude: 1.3, longitude: 103.86 }],
    mode: 'car' as const,
  };

  it('routes through the stops and returns the route for the view', async () => {
    const start = { position: { lat: 1.28, lng: 103.85 }, address: { label: '1 Raffles Place' } };
    const { nb, requests } = fakeNbClient({
      // The route, then one reverse geocode per point (start found, the others none).
      responses: [{ body: ROUTE }, { body: { items: [start] } }, { body: { items: [] } }],
    });
    const result = await showDirections.run(ARGS, nb, {
      ui: 'yes',
      issueMapSession: () => SESSION,
    });
    expect(requests[0]!.url.pathname).toBe('/directions/json');
    expect(requests[0]!.url.searchParams.get('option')).toBe('flexible');
    expect(requests[0]!.body).toMatchObject({
      origin: '1.28,103.85',
      destination: '1.36,103.99',
      waypoints: '1.3,103.86',
      mode: 'car',
      geometry: 'polyline',
    });
    expect(result.structuredContent).toEqual({
      request: ARGS,
      distance_m: 12345,
      duration_s: 1260,
      legs: [
        { distance_m: 5000, duration_s: 600 },
        { distance_m: 7345, duration_s: 660 },
      ],
      geometry: '_p~iF~ps|U_ulLnnqC_mqNvxq`@',
      geometry_format: 'polyline',
      names: ['1 Raffles Place', null, null],
    });
    expect(requests.slice(1).map((r) => r.url.pathname)).toEqual(Array(3).fill('/revgeocode'));
    expect(requests[1]!.url.searchParams.get('at')).toBe('1.28,103.85');
    const text = (result.content[0] as { text: string }).text;
    expect(text).toContain('Route (car): 12.3 km, ~21 min');
    expect(text).toContain('Start: 1 Raffles Place (1.28, 103.85)');
    expect(text).toContain('Stop 1: (1.3, 103.86)');
    expect(text).toContain('Legs: 1) 5.0 km, ~10 min; 2) 7.3 km, ~11 min');
    expect(text).toContain('The user sees this route on an interactive map.');
    expect(text).not.toContain('drag');
    expect(result._meta).toEqual({
      'ai.nextbillion/mapSession': SESSION,
      'ai.nextbillion/routeOptions': ROUTE_OPTIONS,
    });
  });

  it('does not let a stalled address lookup hold the route', async () => {
    const fetchFn: typeof fetch = async (input) => {
      const path = new URL(String(input)).pathname;
      if (path === '/revgeocode') return new Promise<Response>(() => {});
      return new Response(JSON.stringify(ROUTE), {
        headers: { 'content-type': 'application/json' },
      });
    };
    const nb = new NbClient({ apiKey: 'k', fetchFn, sleepFn: async () => {} });
    const started = Date.now();
    const result = await showDirections.run(ARGS, nb, { ui: 'yes' });
    expect(Date.now() - started).toBeLessThan(5000);
    expect((result.structuredContent as { names: unknown }).names).toEqual([null, null, null]);
    expect((result.content[0] as { text: string }).text).toContain('Route (car): 12.3 km');
  });

  it('reports no route but still shows the points', async () => {
    const { nb } = fakeNbClient({ responses: [{ body: { routes: [] } }] });
    const result = await showDirections.run(ARGS, nb, {
      ui: 'unknown',
      issueMapSession: () => SESSION,
    });
    const text = (result.content[0] as { text: string }).text;
    expect(text).toContain('No route found');
    expect(text).not.toContain('map');
    expect(result.structuredContent).toEqual({
      request: ARGS,
      names: [null, null, null],
      legs: [],
    });
    expect(result._meta).toMatchObject({ 'ai.nextbillion/mapSession': SESSION });
  });

  it('withholds the map session from hosts that declared no MCP Apps', async () => {
    const { nb } = fakeNbClient({ responses: [{ body: ROUTE }] });
    const result = await showDirections.run(ARGS, nb, { ui: 'no', issueMapSession: () => SESSION });
    expect(result._meta).toBeUndefined();
    expect((result.content[0] as { text: string }).text).not.toContain('map');
  });

  it('reports relaxed restrictions and leg warnings', async () => {
    const route = {
      routes: [
        {
          ...ROUTE.routes[0],
          restriction_violations: [
            {
              type: 'max_weight',
              limit: 10000,
              vehicle_value: 25000,
              names: ['Bridge Rd'],
              offset: 1,
              length: 1,
            },
          ],
          legs: [
            {
              distance: { value: 5000 },
              duration: { value: 600 },
              warnings: [{ title: 'Origin is in a restricted area' }],
            },
            { distance: { value: 7345 }, duration: { value: 660 } },
          ],
        },
      ],
    };
    const { nb } = fakeNbClient({ responses: [{ body: route }] });
    const result = await showDirections.run({ ...ARGS, mode: 'truck' }, nb, { ui: 'yes' });
    const text = (result.content[0] as { text: string }).text;
    expect(text).toContain('Warnings:');
    expect(text).toContain(
      '- Breaks a max weight restriction (limit 10000, vehicle 25000) on Bridge Rd',
    );
    expect(text).toContain('- Leg 1: Origin is in a restricted area');
    expect(result.structuredContent).toMatchObject({
      warnings: [
        'Breaks a max weight restriction (limit 10000, vehicle 25000) on Bridge Rd',
        'Leg 1: Origin is in a restricted area',
      ],
      restricted_segments: [{ offset: 1, length: 1 }],
    });
  });

  it('describes the option controls from the input schema', () => {
    expect(ROUTE_OPTIONS).toEqual({
      choices: {
        mode: ['car', 'truck', 'motorcycle', 'bike', 'walk'],
        route_type: ['fastest', 'shortest'],
      },
      multi: { avoid: expect.not.arrayContaining(['none']) },
      time: ['departure_time'],
      readOnly: [
        'truck_type',
        'prefer',
        'require',
        'truck_size_cm',
        'truck_weight_kg',
        'truck_axle_load',
      ],
    });
    expect(ROUTE_OPTIONS.multi.avoid).toContain('toll');
  });

  it('passes truck options to Directions in its format', async () => {
    const { nb, requests } = fakeNbClient({ responses: [{ body: ROUTE }] });
    await showDirections.run(
      {
        ...ARGS,
        mode: 'truck',
        prefer: 'truck_route',
        truck_type: ['b_double', 'semi_trailer'],
        truck_size_cm: { height: 400, width: 250, length: 2500 },
        truck_weight_kg: 26000,
        truck_axle_load: 9,
      },
      nb,
      { ui: 'yes' },
    );
    expect(requests[0]!.body).toMatchObject({
      mode: 'truck',
      prefer: 'truck_route',
      truck_type: 'b_double|semi_trailer',
      truck_size: '400,250,2500',
      truck_weight: 26000,
      truck_axle_load: 9,
    });
  });

  it('rejects truck options for other modes and truck_type without prefer', async () => {
    const { nb, requests } = fakeNbClient({ responses: [] });
    await expect(
      showDirections.run({ ...ARGS, truck_weight_kg: 26000 }, nb, { ui: 'yes' }),
    ).rejects.toThrow('truck_weight_kg apply to mode: "truck" only');
    await expect(
      showDirections.run({ ...ARGS, mode: 'truck', truck_type: ['b_double'] }, nb, { ui: 'yes' }),
    ).rejects.toThrow('prefer');
    expect(requests).toHaveLength(0);
  });

  it('caps the waypoints the map can show', () => {
    const many = Array.from({ length: 26 }, () => ({ latitude: 1, longitude: 2 }));
    expect(showDirections.inputSchema.safeParse({ ...ARGS, waypoints: many }).success).toBe(false);
  });
});

describe('show_isochrone', () => {
  const ring = (r: number): number[][] => [
    [103.85 - r, 1.28 - r],
    [103.85 + r, 1.28 - r],
    [103.85 + r, 1.28 + r],
    [103.85 - r, 1.28 + r],
    [103.85 - r, 1.28 - r],
  ];
  const RESPONSE = {
    type: 'FeatureCollection',
    features: [
      {
        type: 'Feature',
        properties: { contour: 20, metric: 'time' },
        geometry: { type: 'Polygon', coordinates: [ring(0.1)] },
      },
      {
        type: 'Feature',
        properties: { contour: 10, metric: 'time' },
        geometry: { type: 'Polygon', coordinates: [ring(0.05)] },
      },
    ],
  };
  const ORIGIN = { latitude: 1.28, longitude: 103.85 };

  it('formats small areas without rounding them to zero', () => {
    expect(formatArea(123.456)).toBe('123.46');
    expect(formatArea(0.000492)).toBe('0.00049');
    expect(formatArea(0)).toBe('0');
  });

  it('asks for polygons, defaults to 10/20/30 minutes and reports each area', async () => {
    const { nb, requests } = fakeNbClient({ responses: [{ body: RESPONSE }] });
    const result = await showIsochrone.run({ origin: ORIGIN }, nb, {
      ui: 'yes',
      issueMapSession: () => SESSION,
    });
    const url = requests[0]!.url;
    expect(url.pathname).toBe('/isochrone/json');
    expect(url.searchParams.get('coordinates')).toBe('1.28,103.85');
    expect(url.searchParams.get('contours_minutes')).toBe('10,20,30');
    expect(url.searchParams.get('polygons')).toBe('true');
    const structured = result.structuredContent as {
      request: unknown;
      contours: Array<{ contour: number; area_km2: number }>;
    };
    expect(structured.request).toEqual({ origin: ORIGIN, contours_minutes: [10, 20, 30] });
    // Sorted from the smallest; a 0.1° square near the equator is about 11.1 km wide.
    expect(structured.contours.map((c) => c.contour)).toEqual([10, 20]);
    expect(structured.contours[1]!.area_km2).toBeGreaterThan(480);
    expect(structured.contours[1]!.area_km2).toBeLessThan(500);
    const text = (result.content[0] as { text: string }).text;
    expect(text).toContain('Reachable areas (car) from (1.28, 103.85):');
    expect(text).toMatch(/- within 10 min: [\d.]+ km²/);
    expect(text).toContain('The user sees these areas on an interactive map.');
    expect(result._meta).toEqual({
      'ai.nextbillion/mapSession': SESSION,
      'ai.nextbillion/isochroneOptions': ISOCHRONE_OPTIONS,
    });
  });

  it('measures by distance when asked and rejects both measures at once', async () => {
    const { nb, requests } = fakeNbClient({ responses: [{ body: { features: [] } }] });
    const result = await showIsochrone.run(
      { origin: ORIGIN, contours_meters: [2000, 5000], mode: 'walk' },
      nb,
      { ui: 'no', issueMapSession: () => SESSION },
    );
    expect(requests[0]!.url.searchParams.get('contours_meters')).toBe('2000,5000');
    expect(requests[0]!.url.searchParams.get('contours_minutes')).toBeNull();
    expect((result.content[0] as { text: string }).text).toContain('No reachable area found');
    expect(result._meta).toBeUndefined();
    await expect(
      showIsochrone.run({ origin: ORIGIN, contours_minutes: [5], contours_meters: [1000] }, nb),
    ).rejects.toThrow('not both');
  });

  it('offers presets within the isochrone limits', () => {
    expect(ISOCHRONE_OPTIONS.modes).toEqual(['car', 'truck', 'motorcycle', 'bike', 'walk']);
    expect(Math.max(...ISOCHRONE_OPTIONS.presets.contours_minutes)).toBeLessThanOrEqual(40);
    expect(Math.max(...ISOCHRONE_OPTIONS.presets.contours_meters)).toBeLessThanOrEqual(60000);
    expect(ISOCHRONE_OPTIONS.maxContours).toBe(4);
  });
});
