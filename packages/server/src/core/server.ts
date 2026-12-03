import { McpServer } from '@modelcontextprotocol/server';
import { NbApiError } from '../nbclient/errors.js';
import type { NbClient } from '../nbclient/client.js';
import { ALL_TOOLS } from '../tools/index.js';
import { ToolInputError, type ToolContext, type ToolResult } from '../tools/types.js';
import type { MapSessionIssuer } from '../http/map-proxy.js';
import {
  LOCATION_MAP_URI,
  MCP_APP_MIME_TYPE,
  UI_EXTENSION_ID,
  locationMapHtml,
  locationMapUiMeta,
} from '../apps/location-map.js';
import { ISOCHRONE_MAP_URI, isochroneMapHtml } from '../apps/isochrone-map.js';
import { PLACES_MAP_URI, placesMapHtml } from '../apps/places-map.js';
import { ROUTE_MAP_URI, routeMapHtml } from '../apps/route-map.js';
import { logError } from '../log.js';
import { SERVER_INSTRUCTIONS } from '../tools/docs/descriptions.js';

export const SERVER_NAME = 'nextbillion-mcp';
export const SERVER_TITLE = 'NextBillion.ai';
export const WEBSITE_URL = 'https://nextbillion.ai';

/**
 * Build one McpServer instance wired to the given NextBillion API client.
 * Used as the per-request factory by the HTTP handler (one instance per request).
 * With `origin` (scheme and host, no path) the server also advertises its icons, which
 * the HTTP app serves at `/favicon.ico` and `/icon.png` (see http/icons.ts).
 *
 * 2026-07-28 spec notes: the SDK provides server/discover, per-request _meta
 * validation, and resultType stamping. The deprecated Roots/Sampling/Logging
 * features are intentionally not implemented. The tool list is static, so
 * tools/list advertises a 24h public cache hint.
 */
export interface BuildServerOptions {
  /** Issues map sessions for the interactive map; without it the map view shows no map. */
  mapSessions?: MapSessionIssuer;
  /** The caller's API key, for map sessions. */
  apiKey?: string;
}

export function buildServer(
  nb: NbClient,
  version: string,
  origin?: string,
  options: BuildServerOptions = {},
): McpServer {
  const icons = origin
    ? [
        { src: `${origin}/icon.png`, mimeType: 'image/png', sizes: ['192x192'] },
        {
          src: `${origin}/favicon.ico`,
          mimeType: 'image/x-icon',
          sizes: ['16x16', '32x32', '48x48'],
        },
      ]
    : undefined;
  const server = new McpServer(
    { name: SERVER_NAME, title: SERVER_TITLE, version, websiteUrl: WEBSITE_URL, icons },
    {
      // MCP Apps (interactive views) is an extension: declared here, used only by hosts
      // that declare it too. Hosts without it ignore the ui:// resource and tool _meta.
      capabilities: {
        tools: {},
        resources: {},
        extensions: { [UI_EXTENSION_ID]: { mimeTypes: [MCP_APP_MIME_TYPE] } },
      },
      instructions: SERVER_INSTRUCTIONS,
      cacheHints: {
        'tools/list': { ttlMs: 86_400_000, cacheScope: 'public' },
        'resources/list': { ttlMs: 86_400_000, cacheScope: 'public' },
      },
    },
  );

  const { mapSessions, apiKey } = options;
  const issueMapSession = mapSessions && apiKey ? () => mapSessions.issue(apiKey) : undefined;

  for (const tool of ALL_TOOLS) {
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: tool.inputSchema,
        // The human-readable name is advertised both as the tool's top-level `title` and as
        // `annotations.title`: the Anthropic connector directory checker reads the latter.
        annotations: { title: tool.title, ...tool.annotations },
        // MCP Apps: the view the host renders with this tool's results. The flat key is the
        // older spelling some hosts still read.
        ...(tool.uiResourceUri
          ? {
              _meta: {
                ui: { resourceUri: tool.uiResourceUri },
                'ui/resourceUri': tool.uiResourceUri,
              },
            }
          : {}),
      },
      async (args: unknown, ctx: unknown): Promise<ToolResult> => {
        const context: ToolContext = {
          ui: uiSupport(ctx, server.server.getClientCapabilities()),
          ...(issueMapSession ? { issueMapSession } : {}),
        };
        try {
          return await tool.run(args as never, nb, context);
        } catch (error) {
          return toToolError(tool.name, error);
        }
      },
    );
  }

  const viewMeta = origin ? locationMapUiMeta(origin) : undefined;
  const views = [
    {
      name: 'location_map',
      uri: LOCATION_MAP_URI,
      title: 'Location map',
      description:
        'Interactive NextBillion.ai map showing the results of show_address and show_location',
      html: locationMapHtml,
    },
    {
      name: 'route_map',
      uri: ROUTE_MAP_URI,
      title: 'Route map',
      description:
        'Interactive NextBillion.ai map showing the route of show_directions; its points can be dragged',
      html: routeMapHtml,
    },
    {
      name: 'isochrone_map',
      uri: ISOCHRONE_MAP_URI,
      title: 'Isochrone map',
      description:
        'Interactive NextBillion.ai map showing the reachable areas of show_isochrone; its centre can be dragged',
      html: isochroneMapHtml,
    },
    {
      name: 'places_map',
      uri: PLACES_MAP_URI,
      title: 'Places map',
      description:
        'Interactive NextBillion.ai map showing the places of show_places as numbered pins; its centre can be dragged',
      html: placesMapHtml,
    },
  ];
  for (const view of views) {
    server.registerResource(
      view.name,
      view.uri,
      {
        title: view.title,
        description: view.description,
        mimeType: MCP_APP_MIME_TYPE,
        ...(viewMeta ? { _meta: { ui: viewMeta } } : {}),
      },
      (uri) => ({
        contents: [
          {
            uri: uri.href,
            mimeType: MCP_APP_MIME_TYPE,
            text: view.html(),
            ...(viewMeta ? { _meta: { ui: viewMeta } } : {}),
          },
        ],
      }),
    );
  }
  return server;
}

/**
 * Whether the calling host renders MCP Apps views. A 2026-07-28 request carries the client's
 * capabilities in its `_meta` envelope; a 2025-era client declared them once at
 * initialisation, which a stateless server only sees on that request.
 */
export function uiSupport(
  ctx: unknown,
  initialised: { extensions?: Record<string, unknown> } | undefined,
): ToolContext['ui'] {
  const envelope = (ctx as { mcpReq?: { envelope?: Record<string, unknown> } } | undefined)?.mcpReq
    ?.envelope;
  const declared =
    (envelope?.['io.modelcontextprotocol/clientCapabilities'] as
      { extensions?: Record<string, unknown> } | undefined) ?? initialised;
  if (!declared) return 'unknown';
  const ui = declared.extensions?.[UI_EXTENSION_ID] as { mimeTypes?: unknown } | undefined;
  return Array.isArray(ui?.mimeTypes) && ui.mimeTypes.includes(MCP_APP_MIME_TYPE) ? 'yes' : 'no';
}

/**
 * Upstream API failures and input validation problems come back as ordinary tool
 * results with isError, so the model can read the message and correct its call.
 */
function toToolError(toolName: string, error: unknown): ToolResult {
  if (error instanceof ToolInputError) {
    return { content: [{ type: 'text', text: `Invalid input: ${error.message}` }], isError: true };
  }
  if (error instanceof NbApiError) {
    return { content: [{ type: 'text', text: error.message }], isError: true };
  }
  logError(`Unexpected error in tool ${toolName}`, error);
  return {
    content: [
      {
        type: 'text',
        text: `Unexpected error in ${toolName}: ${error instanceof Error ? error.message : String(error)}`,
      },
    ],
    isError: true,
  };
}
