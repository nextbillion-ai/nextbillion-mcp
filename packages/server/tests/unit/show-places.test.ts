import { describe, expect, it } from 'vitest';
import { formatDistance, showPlaces, toFoundPlaces } from '../../src/tools/maps/show-places.js';
import { fakeNbClient } from '../helpers/fake-fetch.js';

const SESSION = {
  token: 't',
  styleUrl: 'https://mcp.test/map-proxy/maps/streets/style.json',
  expiresAt: 1,
};
const NEAR = { latitude: 1.2839, longitude: 103.8515 };
const CAFE = {
  id: 'here:pds:place:1',
  title: 'Cafe One',
  address: { label: 'Cafe One, 1 Raffles Place, Singapore' },
  position: { lat: 1.2845, lng: 103.8512 },
  distance: 72,
  categories: [{ id: '100-1100-0010', name: 'Coffee Shop', primary: true }],
  contacts: [{ phone: [{ value: '+65 6000 0000' }], www: [{ value: 'https://cafe.one' }] }],
};

function text(result: { content: unknown[] }): string {
  return (result.content[0] as { text: string }).text;
}

describe('show_places', () => {
  it('searches with Discover around coordinates and lists every place', async () => {
    const { nb, requests } = fakeNbClient({
      responses: [{ body: { items: [CAFE, { title: 'no position' }] } }],
    });
    const result = await showPlaces.run({ query: 'coffee', near: NEAR, radius_m: 500 }, nb, {
      ui: 'yes',
      issueMapSession: () => SESSION,
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url.pathname).toBe('/discover');
    expect(Object.fromEntries(requests[0]!.url.searchParams)).toMatchObject({
      q: 'coffee',
      in: 'circle:1.2839,103.8515;r=500',
      limit: '10',
    });
    expect(result.structuredContent).toEqual({
      request: { query: 'coffee', near: NEAR, radius_m: 500, limit: 10 },
      places: [
        {
          id: 'here:pds:place:1',
          title: 'Cafe One',
          address: '1 Raffles Place, Singapore',
          latitude: 1.2845,
          longitude: 103.8512,
          distance_m: 72,
          categories: ['Coffee Shop'],
          phone: '+65 6000 0000',
          website: 'https://cafe.one',
        },
      ],
    });
    expect(text(result)).toContain('1 place for "coffee" near (1.2839, 103.8515) within 500 m:');
    expect(text(result)).toContain('1. Cafe One — 1 Raffles Place, Singapore');
    expect(text(result)).toContain('The user sees these places as numbered pins');
    expect(result._meta).toEqual({ 'ai.nextbillion/mapSession': SESSION });
  });

  it('geocodes near_address first and browses categories there', async () => {
    const { nb, requests } = fakeNbClient({
      responses: [
        {
          body: {
            items: [
              { address: { label: '1 Raffles Place' }, position: { lat: 1.28, lng: 103.85 } },
            ],
          },
        },
        { body: { items: [{ title: 'Shell', position: { lat: 1.281, lng: 103.85 } }] } },
      ],
    });
    const result = await showPlaces.run(
      { categories: ['petrol-station'], near_address: '1 Raffles Place', country_codes: ['sgp'] },
      nb,
      { ui: 'unknown', issueMapSession: () => SESSION },
    );
    expect(requests[0]!.url.pathname).toBe('/geocode');
    expect(Object.fromEntries(requests[0]!.url.searchParams)).toMatchObject({
      q: '1 Raffles Place',
      in: 'countryCode:SGP',
      limit: '1',
    });
    expect(requests[1]!.url.pathname).toBe('/browse');
    expect(Object.fromEntries(requests[1]!.url.searchParams)).toMatchObject({
      categories: 'petrol-station',
      at: '1.28,103.85',
      in: 'countryCode:SGP',
    });
    const structured = result.structuredContent as {
      request: Record<string, unknown>;
      places: Array<{ distance_m?: number }>;
    };
    // The view re-sends coordinates, never the address.
    expect(structured.request.near).toEqual({ latitude: 1.28, longitude: 103.85 });
    expect(structured.request).not.toHaveProperty('near_address');
    // No distance from the API: computed from the centre (0.001° of latitude ≈ 111 m).
    expect(structured.places[0]!.distance_m).toBeGreaterThan(105);
    expect(structured.places[0]!.distance_m).toBeLessThan(115);
    expect(text(result)).toContain('near 1 Raffles Place (1.28, 103.85)');
    expect(text(result)).not.toContain('The user sees');
  });

  it('rejects an address that does not geocode', async () => {
    const { nb } = fakeNbClient({ responses: [{ body: { items: [] } }] });
    await expect(showPlaces.run({ query: 'coffee', near_address: 'nowhere' }, nb)).rejects.toThrow(
      'No location found for near_address',
    );
  });

  it('needs exactly one of query or categories, and one kind of centre', async () => {
    const { nb } = fakeNbClient({ responses: [] });
    await expect(showPlaces.run({ near: NEAR }, nb)).rejects.toThrow('Provide `query`');
    await expect(showPlaces.run({ query: 'a', categories: ['b'] }, nb)).rejects.toThrow('not both');
    await expect(showPlaces.run({ query: 'a', near: NEAR, near_address: 'x' }, nb)).rejects.toThrow(
      'not both',
    );
    expect(showPlaces.inputSchema.safeParse({ query: 'a', limit: 21 }).success).toBe(false);
  });

  it('rejects a radius without a centre before any request', async () => {
    const { nb, requests } = fakeNbClient({ responses: [] });
    await expect(showPlaces.run({ query: 'a', radius_m: 500 }, nb)).rejects.toThrow(
      'requires `near` or `near_address`',
    );
    expect(requests).toHaveLength(0);
  });

  it('with a radius, uses the countries only to geocode near_address', async () => {
    const { nb, requests } = fakeNbClient({
      responses: [
        { body: { items: [{ title: 'A', position: { lat: 1.28, lng: 103.85 } }] } },
        { body: { items: [] } },
      ],
    });
    await showPlaces.run(
      { query: 'coffee', near_address: '1 Raffles Place', radius_m: 500, country_codes: ['SGP'] },
      nb,
    );
    expect(requests[0]!.url.searchParams.get('in')).toBe('countryCode:SGP');
    expect(requests[1]!.url.searchParams.get('in')).toBe('circle:1.28,103.85;r=500');
  });

  it('falls back to a toll-free number', () => {
    const [place] = toFoundPlaces(
      [{ title: 'x', position: { lat: 1, lng: 2 }, contacts: [{ tollFree: [{ value: '1800' }] }] }],
      undefined,
    );
    expect(place!.phone).toBe('1800');
  });

  it('gives no map when nothing was found', async () => {
    const { nb } = fakeNbClient({ responses: [{ body: { items: [] } }] });
    const result = await showPlaces.run({ query: 'x', near: NEAR }, nb, {
      ui: 'yes',
      issueMapSession: () => SESSION,
    });
    expect(text(result)).toMatch(/^No places found for "x" near \(1.2839, 103.8515\)\.\n/);
    expect(result._meta).toBeUndefined();
  });

  it('shows given places without searching: coordinates as given, addresses geocoded', async () => {
    const { nb, requests } = fakeNbClient({
      responses: [
        {
          body: {
            items: [
              {
                address: { label: '2900 Griffith St, Charlotte, NC 28203, United States' },
                position: { lat: 35.2, lng: -80.86 },
              },
            ],
          },
        },
        { body: { items: [] } },
      ],
    });
    const given = [
      { name: 'Main brewery', address: '2900 Griffith St, Charlotte' },
      { name: 'Barrel Room', latitude: 35.21, longitude: -80.87 },
      { name: 'Ghost', address: 'nowhere at all' },
    ];
    const result = await showPlaces.run({ places: given, country_codes: ['USA'] }, nb, {
      ui: 'yes',
      issueMapSession: () => SESSION,
    });
    // One geocode per address only; no Discover or Browse.
    expect(requests.map((r) => r.url.pathname)).toEqual(['/geocode', '/geocode']);
    expect(requests[0]!.url.searchParams.get('in')).toBe('countryCode:USA');
    expect(result.structuredContent).toEqual({
      request: { places: given },
      places: [
        {
          title: 'Main brewery',
          address: '2900 Griffith St, Charlotte, NC 28203, United States',
          latitude: 35.2,
          longitude: -80.86,
        },
        { title: 'Barrel Room', latitude: 35.21, longitude: -80.87 },
      ],
    });
    expect(text(result)).toContain('2 places shown:');
    expect(text(result)).toContain('Not found (not on the map): Ghost, nowhere at all.');
    expect(result._meta).toEqual({ 'ai.nextbillion/mapSession': SESSION });
  });

  it('keeps the other places when the geocoder rejects one address', async () => {
    const { nb } = fakeNbClient({
      responses: [
        { status: 422, body: { status: 422, msg: 'cannot process' } },
        { status: 401, body: { status: 401, msg: 'bad key' } },
      ],
    });
    const result = await showPlaces.run(
      { places: [{ address: 'weird' }, { name: 'B', latitude: 1, longitude: 2 }] },
      nb,
    );
    expect((result.structuredContent as { places: unknown[] }).places).toEqual([
      { title: 'B', latitude: 1, longitude: 2 },
    ]);
    expect(text(result)).toContain('Not found (not on the map): weird.');
    await expect(showPlaces.run({ places: [{ address: 'x' }] }, nb)).rejects.toThrow();
  });

  it('checks given places', async () => {
    const { nb, requests } = fakeNbClient({ responses: [] });
    await expect(showPlaces.run({ places: [{ name: 'x' }] }, nb)).rejects.toThrow(
      'give an address or latitude and longitude',
    );
    await expect(showPlaces.run({ places: [{ latitude: 1 }] }, nb)).rejects.toThrow(
      'both latitude and longitude',
    );
    await expect(
      showPlaces.run({ places: [{ address: 'a' }], query: 'coffee' }, nb),
    ).rejects.toThrow('not both');
    await expect(showPlaces.run({ places: [{ address: 'a' }], radius_m: 100 }, nb)).rejects.toThrow(
      'apply to a search',
    );
    expect(requests).toHaveLength(0);
  });

  it('formats distances and skips places without a position', () => {
    expect(formatDistance(72)).toBe('72 m');
    expect(formatDistance(1234)).toBe('1.2 km');
    expect(toFoundPlaces([{ title: 'x' }, null], undefined)).toEqual([]);
  });
});
