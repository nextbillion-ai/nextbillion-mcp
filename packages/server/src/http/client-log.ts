import { UI_EXTENSION_ID } from '../apps/location-map.js';

/**
 * One log line per client handshake: which host connects, with which protocol revision, and
 * whether it renders MCP Apps views. Answers "do Claude/ChatGPT speak 2026-07-28 yet?" from
 * the Cloud Run logs. Only the client's self-declared name and version are logged; never keys,
 * tokens or arguments.
 *
 * A 2025-era client sends `initialize` (capabilities in params); a 2026-07-28 client starts
 * with `server/discover` and carries its identity in the request's `_meta` envelope.
 */
export function describeHandshake(body: unknown): string | undefined {
  const message = Array.isArray(body) ? body[0] : body;
  const { method, params } = (message ?? {}) as {
    method?: unknown;
    params?: Record<string, unknown>;
  };
  let info: unknown;
  let capabilities: unknown;
  let version: unknown;
  if (method === 'initialize') {
    info = params?.clientInfo;
    capabilities = params?.capabilities;
    version = params?.protocolVersion;
  } else if (method === 'server/discover') {
    const meta = (params?._meta ?? {}) as Record<string, unknown>;
    info = meta['io.modelcontextprotocol/clientInfo'];
    capabilities = meta['io.modelcontextprotocol/clientCapabilities'];
    version = meta['io.modelcontextprotocol/protocolVersion'];
  } else {
    return undefined;
  }
  const { name, version: clientVersion } = (info ?? {}) as { name?: unknown; version?: unknown };
  const ui = (capabilities as { extensions?: Record<string, unknown> } | undefined)?.extensions?.[
    UI_EXTENSION_ID
  ];
  return (
    `client handshake: ${String(method)} client=${clean(name)}/${clean(clientVersion)} ` +
    `protocol=${clean(version)} mcp_apps=${ui ? 'yes' : 'no'}`
  );
}

/** Self-declared strings from the network: printable ASCII only, bounded length. */
function clean(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) return '-';
  return value.replace(/[^\x21-\x7e]/g, '?').slice(0, 64);
}
