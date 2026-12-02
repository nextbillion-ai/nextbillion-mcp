import { describe, expect, it } from 'vitest';
import { uiSupport } from '../../src/core/server.js';
import { showLocationOnMap } from '../../src/tools/maps/show-location-on-map.js';
import { ToolInputError } from '../../src/tools/types.js';
import { fakeNbClient } from '../helpers/fake-fetch.js';

const SESSION = {
  token: 't',
  styleUrl: 'https://mcp.test/map-proxy/maps/streets/style.json',
  expiresAt: 1,
};

describe('show_location_on_map', () => {
  it('needs exactly one of query and coordinate', async () => {
    const { nb, requests } = fakeNbClient();
    await expect(showLocationOnMap.run({}, nb)).rejects.toBeInstanceOf(ToolInputError);
    await expect(
      showLocationOnMap.run({ query: 'x', coordinate: { latitude: 1, longitude: 2 } }, nb),
    ).rejects.toBeInstanceOf(ToolInputError);
    expect(requests).toHaveLength(0);
  });

  it('geocodes a query with three candidates by default', async () => {
    const { nb, requests } = fakeNbClient({
      responses: [
        {
          body: { items: [{ title: 'A', position: { lat: 1, lng: 2 } }, { title: 'no position' }] },
        },
      ],
    });
    const result = await showLocationOnMap.run({ query: 'A street', country_codes: ['sgp'] }, nb, {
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
    expect(result._meta).toEqual({ 'ai.nextbillion/mapSession': SESSION });
  });

  it('marks a coordinate where it is, labelled with the nearest address', async () => {
    const { nb, requests } = fakeNbClient({
      responses: [
        {
          body: {
            items: [{ position: { lat: 1.1, lng: 2.1 }, address: { label: 'Nearby St 1' } }],
          },
        },
      ],
    });
    const result = await showLocationOnMap.run({ coordinate: { latitude: 1, longitude: 2 } }, nb);
    expect(requests[0]!.url.pathname).toBe('/revgeocode');
    expect(requests[0]!.url.searchParams.get('at')).toBe('1,2');
    expect(result.structuredContent).toEqual({
      places: [{ label: 'Nearby St 1', latitude: 1, longitude: 2 }],
    });
    expect(result._meta).toBeUndefined(); // no issuer: no map session
  });

  it('reports no match without a map session', async () => {
    const { nb } = fakeNbClient({ responses: [{ body: { items: [] } }] });
    const result = await showLocationOnMap.run({ query: 'nowhere' }, nb, {
      ui: 'yes',
      issueMapSession: () => SESSION,
    });
    expect((result.content[0] as { text: string }).text).toContain('No location found');
    expect(result._meta).toBeUndefined();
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
