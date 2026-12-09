import { randomBytes } from 'node:crypto';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { afterEach, describe, expect, it } from 'vitest';
import {
  LOCATION_MAP_URI,
  MAP_SESSION_META_KEY,
  MCP_APP_MIME_TYPE,
  UI_EXTENSION_ID,
} from '../../src/apps/location-map.js';
import { ISOCHRONE_MAP_URI } from '../../src/apps/isochrone-map.js';
import { PLACES_MAP_URI } from '../../src/apps/places-map.js';
import { ROUTE_MAP_URI } from '../../src/apps/route-map.js';
import { createHttpApp } from '../../src/http/app.js';
import type { MapSession } from '../../src/http/map-proxy.js';
import type { FetchApp } from '../../src/http/node-server.js';
import { KeyRing } from '../../src/http/oauth/crypto.js';
import { fakeNbClient } from '../helpers/fake-fetch.js';

/**
 * The interactive location map (MCP Apps) end to end over Streamable HTTP: what a host that
 * renders views sees, what a host without views sees, and the map proxy the view loads its
 * tiles through.
 */
const PUBLIC_URL = new URL('https://mcp.test');
const KEY = 'abcdef0123456789ABCDEF0123456789';
const GEOCODE = {
  items: [
    {
      title: '1 Raffles Place',
      resultType: 'houseNumber',
      position: { lat: 1.2847, lng: 103.8514 },
      address: { label: '1 Raffles Place, Singapore 048616' },
    },
    {
      title: 'Raffles Place MRT',
      position: { lat: 1.2841, lng: 103.8515 },
      address: { label: 'Raffles Place MRT Station, Singapore' },
    },
  ],
};

interface Upstream {
  url: URL;
}

function makeApp(): { app: FetchApp; upstream: Upstream[] } {
  const upstream: Upstream[] = [];
  const app = createHttpApp({
    version: '0.0.0-test',
    publicUrl: PUBLIC_URL,
    issuerUrl: PUBLIC_URL,
    nbClientFactory: (apiKey) => fakeNbClient({ responses: [{ body: GEOCODE }], apiKey }).nb,
    oauth: { keyRing: new KeyRing([randomBytes(32)]), probeApiKey: async () => 'valid' },
    apiBaseUrl: 'https://api.nb.test',
    mapProxyFetch: async (input) => {
      const url = new URL(String(input));
      upstream.push({ url });
      if (url.pathname.endsWith('style.json')) {
        return new Response(
          JSON.stringify({
            version: 8,
            sources: { nb: { type: 'vector', url: 'https://api.nb.test/tiles/v3/tiles.json' } },
            glyphs: 'https://api.nb.test/fonts/{fontstack}/{range}.pbf',
            sprite: 'https://api.nb.test/maps/sprites/streets',
          }),
          { headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.pathname.includes('missing')) return new Response(`no ${url}`, { status: 404 });
      if (url.pathname.includes('stall')) {
        // Headers arrive, then the body fails (as when the fetch timeout fires mid-body).
        const body = new ReadableStream({
          start(controller) {
            controller.error(new Error(`timed out reading ${url}`));
          },
        });
        return new Response(body, {
          headers: {
            'content-type': url.pathname.endsWith('.json') ? 'application/json' : 'image/png',
          },
        });
      }
      return new Response(new Uint8Array([1, 2, 3]), {
        headers: { 'content-type': 'application/x-protobuf' },
      });
    },
  });
  return { app, upstream };
}

/**
 * `modern` speaks the 2026-07-28 revision (capabilities on every request); `legacy` the
 * 2025 revisions (capabilities only in `initialize`, which this stateless server forgets).
 */
async function connect(
  app: FetchApp,
  withUi: boolean,
  era: 'modern' | 'legacy' = 'modern',
): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(PUBLIC_URL, {
    fetch: (input, init) => app.fetch(new Request(input, init)),
    requestInit: { headers: { authorization: `Bearer ${KEY}` } },
  });
  const client = new Client(
    { name: 'map-conformance', version: '0.0.0' },
    {
      versionNegotiation: { mode: era === 'modern' ? 'auto' : 'legacy' },
      ...(withUi
        ? {
            capabilities: {
              extensions: { [UI_EXTENSION_ID]: { mimeTypes: [MCP_APP_MIME_TYPE] } },
            },
          }
        : {}),
    },
  );
  await client.connect(transport);
  return client;
}

const open: Array<{ close(): Promise<void> }> = [];
afterEach(async () => {
  while (open.length) await open.pop()!.close();
});

async function showMap(client: Client) {
  return client.callTool({
    name: 'show_address',
    arguments: { address: '1 Raffles Place', country_codes: ['SGP'] },
  });
}

describe('location map (MCP Apps)', () => {
  it('declares the extension, links the tool to its view and serves the view', async () => {
    const { app } = makeApp();
    open.push(app);
    const client = await connect(app, true);
    open.push(client);

    expect(client.getServerCapabilities()?.extensions?.[UI_EXTENSION_ID]).toEqual({
      mimeTypes: [MCP_APP_MIME_TYPE],
    });
    const tools = (await client.listTools()).tools;
    for (const name of ['show_address', 'show_location']) {
      const tool = tools.find((t) => t.name === name);
      expect(tool?._meta).toMatchObject({ ui: { resourceUri: LOCATION_MAP_URI } });
    }

    expect(tools.find((t) => t.name === 'show_directions')?._meta).toMatchObject({
      ui: { resourceUri: ROUTE_MAP_URI },
    });
    expect(tools.find((t) => t.name === 'show_isochrone')?._meta).toMatchObject({
      ui: { resourceUri: ISOCHRONE_MAP_URI },
    });
    expect(tools.find((t) => t.name === 'show_places')?._meta).toMatchObject({
      ui: { resourceUri: PLACES_MAP_URI },
    });

    const listed = (await client.listResources()).resources;
    expect(listed.map((r) => r.uri).sort()).toEqual(
      [LOCATION_MAP_URI, ROUTE_MAP_URI, ISOCHRONE_MAP_URI, PLACES_MAP_URI].sort(),
    );
    const iso = await client.readResource({ uri: ISOCHRONE_MAP_URI });
    expect((iso.contents[0] as { text: string }).text).toContain('NextBillion.ai isochrone map');
    const places = await client.readResource({ uri: PLACES_MAP_URI });
    expect((places.contents[0] as { text: string }).text).toContain('NextBillion.ai places map');
    const route = await client.readResource({ uri: ROUTE_MAP_URI });
    expect((route.contents[0] as { text: string }).text).toContain('NextBillion.ai route map');
    const read = await client.readResource({ uri: LOCATION_MAP_URI });
    const content = read.contents[0] as { mimeType: string; text: string; _meta?: unknown };
    expect(content.mimeType).toBe(MCP_APP_MIME_TYPE);
    expect(content.text).toContain('https://maps-gl.nextbillion.io/maps/v2/api/js');
    // The SDK loads in the background, so the view's script (and its handshake) never waits
    // for it, and the SDK stylesheet comes after that script.
    expect(content.text).toContain(
      '<script id="nb-sdk" async src="https://maps-gl.nextbillion.io/maps/v2/api/js">',
    );
    expect(content.text.indexOf('<link rel="stylesheet"')).toBeGreaterThan(
      content.text.lastIndexOf('<script>'),
    );
    expect(content._meta).toEqual({
      ui: {
        csp: {
          connectDomains: ['https://mcp.test', 'https://maps-gl.nextbillion.io'],
          resourceDomains: ['https://maps-gl.nextbillion.io', 'https://mcp.test'],
        },
        prefersBorder: true,
      },
    });
  });

  it('gives a host that renders views the places and a map session, never the API key', async () => {
    const { app } = makeApp();
    open.push(app);
    const client = await connect(app, true);
    open.push(client);
    const result = await showMap(client);

    expect(result.isError).toBeFalsy();
    const text = (result.content as Array<{ text: string }>)[0]!.text;
    expect(text).toContain('Top match: 1 Raffles Place, Singapore 048616 (1.2847, 103.8514)');
    expect(text).toContain('interactive map');
    expect(result.structuredContent).toMatchObject({
      places: [
        { label: '1 Raffles Place, Singapore 048616', latitude: 1.2847, longitude: 103.8514 },
        { label: 'Raffles Place MRT Station, Singapore' },
      ],
    });
    const session = result._meta?.[MAP_SESSION_META_KEY] as MapSession;
    expect(session.styleUrl).toBe('https://mcp.test/map-proxy/maps/streets/style.json');
    expect(session.darkStyleUrl).toBe('https://mcp.test/map-proxy/maps/dark/style.json');
    expect(session.token.startsWith('v1.')).toBe(true);
    expect(JSON.stringify(result)).not.toContain(KEY);
  });

  it('gives a host without views the same matches as text and no map session', async () => {
    const { app } = makeApp();
    open.push(app);
    const client = await connect(app, false);
    open.push(client);
    const result = await showMap(client);

    expect(result.isError).toBeFalsy();
    const text = (result.content as Array<{ text: string }>)[0]!.text;
    expect(text).toContain('Top match: 1 Raffles Place');
    expect(text).not.toContain('interactive map');
    expect(result._meta?.[MAP_SESSION_META_KEY]).toBeUndefined();
  });

  it('gives a 2025-era host a map session but does not tell the model it sees a map', async () => {
    const { app } = makeApp();
    open.push(app);
    const client = await connect(app, true, 'legacy');
    open.push(client);
    const result = await showMap(client);
    const text = (result.content as Array<{ text: string }>)[0]!.text;
    expect(text).toContain('Top match: 1 Raffles Place');
    expect(text).not.toContain('interactive map');
    const session = result._meta?.[MAP_SESSION_META_KEY] as MapSession;
    expect(session.styleUrl).toBe('https://mcp.test/map-proxy/maps/streets/style.json');
    expect(JSON.stringify(result)).not.toContain(KEY);
  });

  it('proxies map data with the real key and points follow-up URLs back at itself', async () => {
    const { app, upstream } = makeApp();
    open.push(app);
    const client = await connect(app, true);
    open.push(client);
    const session = (await showMap(client))._meta?.[MAP_SESSION_META_KEY] as MapSession;

    const style = await app.fetch(
      new Request(`${session.styleUrl}?key=${encodeURIComponent(session.token)}`),
    );
    expect(style.status).toBe(200);
    expect(style.headers.get('access-control-allow-origin')).toBe('*');
    const body = await style.text();
    expect(JSON.parse(body)).toMatchObject({
      sources: { nb: { url: 'https://mcp.test/map-proxy/tiles/v3/tiles.json' } },
      glyphs: 'https://mcp.test/map-proxy/fonts/{fontstack}/{range}.pbf',
      sprite: 'https://mcp.test/map-proxy/maps/sprites/streets',
    });
    expect(body).not.toContain(KEY);
    expect(upstream[0]!.url.href).toBe(`https://api.nb.test/maps/streets/style.json?key=${KEY}`);

    const tile = await app.fetch(
      new Request(
        `https://mcp.test/map-proxy/tiles/v3/1/2/3.pbf?key=${encodeURIComponent(session.token)}&lang=en`,
      ),
    );
    expect(tile.status).toBe(200);
    expect(new Uint8Array(await tile.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
    expect(upstream[1]!.url.searchParams.get('lang')).toBe('en');
    expect(upstream[1]!.url.searchParams.getAll('key')).toEqual([KEY]);

    // An upstream error keeps its status but not its body (which could echo the key).
    const missing = await app.fetch(
      new Request(
        `https://mcp.test/map-proxy/tiles/missing.pbf?key=${encodeURIComponent(session.token)}`,
      ),
    );
    expect(missing.status).toBe(404);
    expect(await missing.text()).not.toContain(KEY);

    // The documented glyph route (/fonts/...) goes through too.
    const glyphs = await app.fetch(
      new Request(
        `https://mcp.test/map-proxy/fonts/Noto%20Sans%20Regular/0-255.pbf?key=${encodeURIComponent(session.token)}`,
      ),
    );
    expect(glyphs.status).toBe(200);
    expect(upstream.at(-1)!.url.pathname).toBe('/fonts/Noto%20Sans%20Regular/0-255.pbf');

    // So does the style's sprite (map icons: points of interest, one-way arrows).
    const sprite = await app.fetch(
      new Request(
        `https://mcp.test/map-proxy/sprites/abc/sprite.json?key=${encodeURIComponent(session.token)}`,
      ),
    );
    expect(sprite.status).toBe(200);
    expect(upstream.at(-1)!.url.pathname).toBe('/sprites/abc/sprite.json');

    // A body that fails mid-read is a 502, not an unhandled error.
    for (const path of ['tiles/stall.png', 'tiles/stall.json']) {
      const stalled = await app.fetch(
        new Request(`https://mcp.test/map-proxy/${path}?key=${encodeURIComponent(session.token)}`),
      );
      expect(stalled.status).toBe(502);
      expect(await stalled.text()).not.toContain(KEY);
    }
  });

  it('refuses map data without a valid map session or outside the map paths', async () => {
    const { app, upstream } = makeApp();
    open.push(app);
    const client = await connect(app, true);
    open.push(client);
    const session = (await showMap(client))._meta?.[MAP_SESSION_META_KEY] as MapSession;
    const style = 'https://mcp.test/map-proxy/maps/streets/style.json';

    expect((await app.fetch(new Request(style))).status).toBe(401);
    expect((await app.fetch(new Request(`${style}?key=${KEY}`))).status).toBe(401);
    expect((await app.fetch(new Request(`${style}?key=v1.garbage.a.b.c`))).status).toBe(401);
    // A map session is not an API path pass: only map data is forwarded.
    const token = encodeURIComponent(session.token);
    expect(
      (await app.fetch(new Request(`https://mcp.test/map-proxy/directions/json?key=${token}`)))
        .status,
    ).toBe(404);
    expect(
      (await app.fetch(new Request(`https://mcp.test/map-proxy/maps/../directions?key=${token}`)))
        .status,
    ).toBe(404);
    expect(upstream).toEqual([]);
  });

  it('does not accept a map session as an MCP access token', async () => {
    const { app } = makeApp();
    open.push(app);
    const client = await connect(app, true);
    open.push(client);
    const session = (await showMap(client))._meta?.[MAP_SESSION_META_KEY] as MapSession;
    const response = await app.fetch(
      new Request('https://mcp.test/', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${session.token}`,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      }),
    );
    expect(response.status).toBe(401);
  });
});
