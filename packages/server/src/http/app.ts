import {
  createMcpHandler,
  verifyBearerToken,
  bearerAuthChallengeResponse,
  getOAuthProtectedResourceMetadataUrl,
  type OAuthTokenVerifier,
} from '@modelcontextprotocol/server';
import { buildServer } from '../core/server.js';
import { FAVICON_ICO, ICON_PNG } from './icons.js';
import { DOCS_URL, landingPage } from './landing.js';
import { MAP_PROXY_PREFIX, handleMapProxy, mapSessionIssuer } from './map-proxy.js';
import { describeHandshake } from './client-log.js';
import { logInfo } from '../log.js';
import type { NbClient } from '../nbclient/client.js';
import { UnauthenticatedNbClient } from '../nbclient/unauthenticated.js';
import { ALL_TOOLS } from '../tools/index.js';
import {
  API_SCOPE,
  ApiKeyVerifier,
  apiKeyFromAuth,
  authenticationRequired,
  callsProtectedTool,
  protectedToolNames,
} from './auth.js';
import type { FetchApp } from './node-server.js';
import type { KeyRing } from './oauth/crypto.js';
import type { ApiKeyProbeResult } from './oauth/probe.js';
import { AuthorizationServer } from './oauth/server.js';

export interface HttpAppOptions {
  version: string;
  /** The URL users enter in their host; also the OAuth `resource`. No trailing slash. */
  publicUrl: URL;
  /** Issuer of the authorization server advertised to hosts. */
  issuerUrl: URL;
  /** Builds the API client for one request from the caller's key. */
  nbClientFactory: (apiKey: string) => NbClient;
  /** Token verifier; defaults to the authorization server's (or bare API keys without one). */
  verifier?: OAuthTokenVerifier;
  /**
   * Enables the built-in OAuth authorization server at `/oauth/*` (paste-your-API-key
   * sign-in). Without it the server only accepts bare API keys as bearer tokens.
   */
  oauth?: {
    keyRing: KeyRing;
    probeApiKey?: (apiKey: string) => Promise<ApiKeyProbeResult>;
    fetchFn?: typeof fetch;
  };
  /** Extra facts for /health (documentation index version and origin). */
  docsIndexInfo?: () => Record<string, unknown>;
  /**
   * Domain-verification tokens: `GET /.well-known/<name>` answers the value as text/plain.
   * Entries with an empty value are not served. See verification-tokens.ts.
   */
  verificationTokens?: Readonly<Record<string, string>>;
  /**
   * NextBillion.ai API base URL the map proxy forwards to (default https://api.nextbillion.io).
   * The interactive map needs the OAuth key ring to seal map sessions; without `oauth` the
   * map view shows the matches as a list only.
   */
  apiBaseUrl?: string;
  /** Injectable fetch for the map proxy (tests). */
  mapProxyFetch?: typeof fetch;
}

const JSON_HEADERS = { 'content-type': 'application/json', 'cache-control': 'no-store' };

/**
 * The hosted server as a `fetch(Request) → Response` app. Stateless by construction: the
 * MCP SDK builds one server instance per request (`createMcpHandler`), and the API client
 * for that instance is created from the key carried in the request's bearer token. Nothing
 * about a caller is kept between requests.
 *
 * Routes:
 *   GET  /health, /healthz                         liveness (see note on /healthz below)
 *   GET  /favicon.ico, /icon.png                   the server's icon (icons.ts)
 *   GET  /                                         HTML landing page linking the icon (landing.ts)
 *   GET  /.well-known/oauth-protected-resource     RFC 9728 document pointing at the issuer
 *   GET  /.well-known/<name>                       domain-verification token (verificationTokens)
 *   GET  /map-proxy/{maps,tiles}/...               map data for the interactive map (map-proxy.ts)
 *   *    /.well-known/oauth-authorization-server, /oauth/{authorize,token,register}
 *                                                  the built-in authorization server (optional)
 *   *    <publicUrl.pathname>                      the MCP endpoint (both protocol eras)
 */
export function createHttpApp(options: HttpAppOptions): FetchApp {
  const authServer = options.oauth
    ? new AuthorizationServer({
        issuerUrl: options.issuerUrl,
        resourceUrl: options.publicUrl,
        keyRing: options.oauth.keyRing,
        probeApiKey: options.oauth.probeApiKey,
        fetchFn: options.oauth.fetchFn,
      })
    : undefined;
  const verifier = options.verifier ?? authServer?.verifier ?? new ApiKeyVerifier();
  const mcpPath = options.publicUrl.pathname || '/';
  const resource = options.publicUrl.href.replace(/\/$/, '');
  const resourceMetadataUrl = getOAuthProtectedResourceMetadataUrl(options.publicUrl);
  const protectedTools = protectedToolNames(ALL_TOOLS);
  const protectedResourceMetadata = {
    resource,
    authorization_servers: [options.issuerUrl.href.replace(/\/$/, '')],
    bearer_methods_supported: ['header'],
    scopes_supported: [API_SCOPE],
    resource_name: 'NextBillion.ai MCP',
    resource_documentation: DOCS_URL,
  };

  const origin = options.publicUrl.origin;
  const apiBaseUrl = options.apiBaseUrl ?? 'https://api.nextbillion.io';
  const mapSessions = options.oauth ? mapSessionIssuer(options.oauth.keyRing, origin) : undefined;

  const handler = createMcpHandler((ctx) => {
    const apiKey = apiKeyFromAuth(ctx.authInfo);
    const nb = apiKey ? options.nbClientFactory(apiKey) : new UnauthenticatedNbClient();
    // The icons and the map proxy are served at the origin root, whatever path the MCP
    // endpoint has.
    return buildServer(nb, options.version, origin, { mapSessions, apiKey });
  });

  return {
    async fetch(request: Request): Promise<Response> {
      const url = new URL(request.url);
      const path = url.pathname.replace(/\/+$/, '') || '/';

      // /health is the public liveness URL; Google's front end intercepts the exact path
      // /healthz on run.app and custom domains (branded 404 before the container), so that one
      // is kept only for the container probes, which bypass the front end.
      if (path === '/health' || path === '/healthz') {
        return json({
          status: 'ok',
          name: 'nextbillion-mcp',
          version: options.version,
          ...(options.docsIndexInfo ? { docs: options.docsIndexInfo() } : {}),
        });
      }
      if (path === '/.well-known/oauth-protected-resource') {
        return wellKnown(request, protectedResourceMetadata);
      }
      // Directories and hosts show the favicon of the server URL next to the server name.
      if (path === '/favicon.ico') return icon(request, FAVICON_ICO, 'image/x-icon');
      if (path === '/icon.png') return icon(request, ICON_PNG, 'image/png');
      if (path.startsWith(`${MAP_PROXY_PREFIX}/`) && options.oauth) {
        return handleMapProxy(request, {
          keyRing: options.oauth.keyRing,
          origin,
          upstream: apiBaseUrl,
          fetchFn: options.mapProxyFetch,
        });
      }
      if (authServer) {
        const handled = await authServer.handle(request);
        if (handled) return handled;
      }
      // After the OAuth routes on purpose: a token named like an OAuth document cannot shadow it.
      const token = verificationToken(path, options.verificationTokens);
      if (token !== undefined) {
        if (request.method !== 'GET' && request.method !== 'HEAD') {
          return new Response(null, { status: 405, headers: { allow: 'GET' } });
        }
        return new Response(token, {
          status: 200,
          headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
        });
      }
      // A browser or crawler opening the root (or the endpoint) gets an HTML page that links
      // the icon. A host opening the endpoint's event stream asks for text/event-stream and
      // goes to the transport instead, which answers 405 (no server-initiated stream).
      if (
        (path === '/' || path === mcpPath) &&
        (request.method === 'GET' || request.method === 'HEAD') &&
        !(request.headers.get('accept') ?? '').includes('text/event-stream')
      ) {
        return landingPage(request, {
          version: options.version,
          resource,
          origin: options.publicUrl.origin,
        });
      }
      if (path !== mcpPath) {
        return json({ error: 'not_found', mcp_endpoint: resource }, 404);
      }

      // 1. Verify a bearer token when one is sent. A bad token is refused outright.
      const authorization = request.headers.get('authorization');
      let authInfo;
      if (authorization) {
        try {
          authInfo = await verifyBearerToken(authorization, { verifier, resourceMetadataUrl });
        } catch (error) {
          return bearerAuthChallengeResponse(error, { resourceMetadataUrl });
        }
      }

      // 2. Lazy authentication: anonymous requests may initialise, list tools and use the
      //    documentation tools; a call to an API tool gets the 401 that starts sign-in.
      let parsedBody: unknown;
      let forwarded = request;
      if (request.method === 'POST') {
        const text = await request.text();
        if (text.length > 0) {
          try {
            parsedBody = JSON.parse(text);
          } catch {
            return json({ error: 'invalid_request', error_description: 'Body is not JSON' }, 400);
          }
        }
        const handshake = describeHandshake(parsedBody);
        if (handshake) logInfo(handshake);
        forwarded = new Request(request.url, {
          method: 'POST',
          headers: request.headers,
          body: text,
        });
        if (!authInfo) {
          const call = {
            mcpMethod: request.headers.get('mcp-method'),
            mcpName: request.headers.get('mcp-name'),
            body: parsedBody,
          };
          if (callsProtectedTool(call, protectedTools)) {
            return authenticationRequired(
              resourceMetadataUrl,
              'This tool calls the NextBillion.ai API; sign in or send your API key as a bearer token.',
            );
          }
        }
      }

      const response = await handler.fetch(forwarded, { authInfo, parsedBody });
      if (request.method === 'GET' || request.method === 'HEAD') {
        // Same URL as the landing page, chosen by Accept: this answer (the 405 for the event
        // stream, which is heuristically cacheable) must not be reused for a browser's GET.
        const headers = new Headers(response.headers);
        headers.set('cache-control', 'no-store');
        headers.set('vary', 'accept');
        return new Response(response.body, {
          status: response.status,
          statusText: response.statusText,
          headers,
        });
      }
      return response;
    },
    close: () => handler.close(),
  };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
}

/** A static image. Cacheable for a day and fetchable cross-origin (hosts render it in a web UI). */
function icon(request: Request, bytes: Uint8Array<ArrayBuffer>, contentType: string): Response {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response(null, { status: 405, headers: { allow: 'GET, HEAD' } });
  }
  return new Response(bytes, {
    status: 200,
    headers: {
      'content-type': contentType,
      'content-length': String(bytes.byteLength),
      'cache-control': 'public, max-age=86400',
      'access-control-allow-origin': '*',
    },
  });
}

/** Discovery documents are fetched cross-origin by hosts; answer CORS preflight and GET only. */
/** The token to serve for `/.well-known/<name>`, or undefined when the path is not one. */
function verificationToken(
  path: string,
  tokens: Readonly<Record<string, string>> | undefined,
): string | undefined {
  const name = path.startsWith('/.well-known/') ? path.slice('/.well-known/'.length) : '';
  if (!name || name.includes('/') || !tokens) return undefined;
  const token = Object.prototype.hasOwnProperty.call(tokens, name) ? tokens[name] : '';
  return token ? token : undefined;
}

function wellKnown(request: Request, document: unknown): Response {
  const cors = {
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET, OPTIONS',
    'access-control-allow-headers': 'mcp-protocol-version, content-type',
  };
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response(null, { status: 405, headers: { ...cors, allow: 'GET, OPTIONS' } });
  }
  return new Response(JSON.stringify(document), {
    status: 200,
    headers: {
      ...cors,
      'content-type': 'application/json',
      'cache-control': 'public, max-age=300',
    },
  });
}
