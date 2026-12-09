/**
 * All logging goes to stderr, where Cloud Run collects it. The MCP `logging`
 * capability is deprecated in the 2026-07-28 revision and is not used.
 */
export function logError(message: string, error?: unknown): void {
  const detail =
    error instanceof Error ? `: ${error.message}` : error ? `: ${describe(error)}` : '';
  console.error(`[nextbillion-mcp] ${message}${detail}`);
}

/** A thrown non-Error as text: strings as they are, other values as JSON when possible. */
function describe(value: unknown): string {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value) ?? typeof value;
  } catch {
    return typeof value; // circular or BigInt
  }
}

export function logInfo(message: string): void {
  console.error(`[nextbillion-mcp] ${message}`);
}
