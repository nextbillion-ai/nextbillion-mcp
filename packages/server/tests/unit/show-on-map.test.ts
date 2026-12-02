import { describe, expect, it } from 'vitest';
import { uiSupport } from '../../src/core/server.js';
import { showAddress } from '../../src/tools/maps/show-address.js';
import { showLocation } from '../../src/tools/maps/show-location.js';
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
