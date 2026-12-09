import type { KeyRing } from './oauth/crypto.js';

/**
 * Map sessions: how the interactive map (an MCP App rendered by the host in a sandboxed
 * iframe) loads NextBillion.ai map tiles without ever seeing the caller's API key.
 *
 * The NextBillion Web SDK appends `key=<api key>` to every style, source, tile, glyph and
 * sprite request. Handing it the real key would put that key into the tool result, which
 * hosts keep in the conversation (and share with it). Instead the tool hands out a map
 * session token: the caller's key sealed with the server's token key, of its own token kind
 * (so it can never be used as an MCP access token), valid for one hour. The map's style
 * points at this proxy, the SDK sends the session token as `key`, and the proxy swaps in the
 * real key before forwarding to the NextBillion.ai API. Responses that carry URLs (the style
 * and TileJSON documents) are rewritten so every follow-up request comes back here too.
 */

/** Path prefix of the proxy on the MCP server's origin. */
export const MAP_PROXY_PREFIX = '/map-proxy';

/** How long a map session token stays valid. */
export const MAP_SESSION_TTL_SECONDS = 3600;

/** Upstream paths the proxy forwards. Everything else is refused (it is not a general API proxy). */
const ALLOWED_UPSTREAM_PATH = /^\/(maps|tiles|fonts|sprites)\//;

/** Largest upstream response the proxy passes on (vector tiles are well under 1 MB). */
const MAX_UPSTREAM_BYTES = 8 * 1024 * 1024;

export interface MapSession {
  /** Value the Web SDK sends as `key` (see `nextbillion.setApiKey`). */
  token: string;
  /** Style document to load, already pointing at the proxy. */
  styleUrl: string;
  /** NextBillion.ai's dark style, for hosts in a dark theme. */
  darkStyleUrl: string;
  /** Unix seconds after which the proxy refuses the token. */
  expiresAt: number;
}

export interface MapSessionIssuer {
  issue(apiKey: string): MapSession;
}

export function mapSessionIssuer(keyRing: KeyRing, origin: string): MapSessionIssuer {
  return {
    issue(apiKey) {
      const now = Math.floor(Date.now() / 1000);
      return {
        token: keyRing.seal('map', { k: apiKey }, MAP_SESSION_TTL_SECONDS, now),
        styleUrl: `${origin}${MAP_PROXY_PREFIX}/maps/streets/style.json`,
        darkStyleUrl: `${origin}${MAP_PROXY_PREFIX}/maps/dark/style.json`,
        expiresAt: now + MAP_SESSION_TTL_SECONDS,
      };
    },
  };
}

export interface MapProxyOptions {
  keyRing: KeyRing;
  /** Origin of this server (scheme and host), used to rewrite URLs in style documents. */
  origin: string;
  /** NextBillion.ai API base URL, e.g. https://api.nextbillion.io. */
  upstream: string;
  fetchFn?: typeof fetch;
}

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, OPTIONS',
};

/**
 * Handles `GET /map-proxy/<upstream path>?key=<map session token>&...`. The iframe that
 * calls it runs on the host's sandbox origin, so every answer allows any origin: the
 * credential travels in the URL, never in cookies.
 */
export async function handleMapProxy(
  request: Request,
  options: MapProxyOptions,
): Promise<Response> {
  if (request.method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers: { ...CORS, 'access-control-max-age': '86400' },
    });
  }
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return refuse(405, 'method_not_allowed', { allow: 'GET, OPTIONS' });
  }
  const url = new URL(request.url);
  const upstreamPath = url.pathname.slice(MAP_PROXY_PREFIX.length);
  if (!ALLOWED_UPSTREAM_PATH.test(upstreamPath) || upstreamPath.includes('..')) {
    return refuse(404, 'not_found');
  }
  const token = url.searchParams.get('key');
  const session = token ? options.keyRing.open('map', token) : undefined;
  if (!session || typeof session.k !== 'string') {
    return refuse(401, 'map_session_expired');
  }

  const upstreamBase = options.upstream.replace(/\/+$/, '');
  const target = new URL(upstreamBase + upstreamPath);
  for (const [name, value] of url.searchParams) {
    if (name !== 'key') target.searchParams.append(name, value);
  }
  target.searchParams.set('key', session.k);

  let upstream: Response;
  try {
    upstream = await (options.fetchFn ?? fetch)(target, {
      headers: { accept: request.headers.get('accept') ?? '*/*' },
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    return refuse(502, 'upstream_unavailable');
  }
  if (!upstream.ok) {
    // Pass the status on (404 for a missing tile is normal) without the upstream body,
    // which could echo the request URL and with it the real key.
    await upstream.body?.cancel();
    return refuse(upstream.status, 'upstream_error');
  }

  const contentType = upstream.headers.get('content-type') ?? 'application/octet-stream';
  const headers: Record<string, string> = {
    ...CORS,
    'content-type': contentType,
    // The token is part of the URL, so a cached copy is only ever reused by the same session.
    'cache-control': 'private, max-age=3600',
  };

  if (/json/i.test(contentType)) {
    let text: string;
    try {
      text = await upstream.text();
    } catch {
      // The timeout can fire while the body is still streaming.
      return refuse(502, 'upstream_unavailable');
    }
    if (text.length > MAX_UPSTREAM_BYTES) return refuse(502, 'upstream_too_large');
    const proxied = rewriteUpstreamUrls(text, upstreamBase, options.origin + MAP_PROXY_PREFIX);
    return new Response(request.method === 'HEAD' ? null : scrubKey(proxied, session.k), {
      status: 200,
      headers,
    });
  }

  const length = Number(upstream.headers.get('content-length') ?? 0);
  if (length > MAX_UPSTREAM_BYTES) {
    await upstream.body?.cancel();
    return refuse(502, 'upstream_too_large');
  }
  // fetch() has already decoded the body, so the upstream content-encoding is not forwarded.
  let bytes: Uint8Array<ArrayBuffer>;
  try {
    bytes = new Uint8Array(await upstream.arrayBuffer());
  } catch {
    return refuse(502, 'upstream_unavailable');
  }
  if (bytes.byteLength > MAX_UPSTREAM_BYTES) return refuse(502, 'upstream_too_large');
  return new Response(request.method === 'HEAD' ? null : bytes, { status: 200, headers });
}

/** Points every absolute URL of the API (style sources, tiles, glyphs, sprites) at the proxy. */
export function rewriteUpstreamUrls(text: string, upstreamBase: string, proxyBase: string): string {
  const escaped = upstreamBase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // JSON may escape the slashes ("https:\/\/api..."); handle both spellings.
  const slashEscaped = upstreamBase.replace(/\//g, '\\/').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return text
    .replace(new RegExp(escaped, 'g'), proxyBase)
    .replace(new RegExp(slashEscaped, 'g'), proxyBase.replace(/\//g, '\\/'));
}

/** Belt and braces: a document that echoes the real key must not hand it to the browser. */
function scrubKey(text: string, apiKey: string): string {
  return apiKey.length >= 8 ? text.split(apiKey).join('') : text;
}

function refuse(status: number, error: string, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ error }), {
    status,
    headers: {
      ...CORS,
      ...extra,
      'content-type': 'application/json',
      'cache-control': 'no-store',
    },
  });
}
