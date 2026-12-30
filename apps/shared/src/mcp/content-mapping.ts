/**
 * The cap on MCP text the hub hands to the model itself, such as a resource it
 * read. Tool results are normalized, flattened and capped by the runtime
 * (`crates/mangostudio-runtime-cold/src/mcp/content.rs`), with the same limit
 * and marker.
 *
 * Kept out of the `mcp` barrel on purpose: the capping measures UTF-8 with
 * `Buffer`, which is a Node global the browser does not have, and the frontend
 * value-imports that barrel for its schemas. Same split as
 * `@mangostudio/shared/library/host` — Node-reaching shared code gets its own
 * export subpath so the bundle never resolves it.
 */

/** Cap on the flattened result so a dumping tool cannot flood the context window. */
export const MCP_RESULT_MAX_BYTES = 64 * 1024;

export const MCP_RESULT_TRUNCATION_MARKER = '\n\n[MCP tool result truncated at 64 KiB]';

const REPLACEMENT_CHAR = '\uFFFD';

export function capMcpResultText(text: string): string {
  if (Buffer.byteLength(text, 'utf8') <= MCP_RESULT_MAX_BYTES) return text;
  const capped = truncateUtf8(text, MCP_RESULT_MAX_BYTES);
  return `${capped}${MCP_RESULT_TRUNCATION_MARKER}`;
}

function truncateUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  const buffer = Buffer.from(text, 'utf8').subarray(0, maxBytes);
  // toString drops a trailing partial UTF-8 sequence via the replacement char;
  // strip it so the capped text ends on a clean boundary.
  return stripTrailingReplacementChars(buffer.toString('utf8'));
}

/** Strips trailing U+FFFD without a regex (CodeQL rejects polynomial replace). */
function stripTrailingReplacementChars(text: string): string {
  let end = text.length;
  while (end > 0 && text.endsWith(REPLACEMENT_CHAR, end)) {
    end -= REPLACEMENT_CHAR.length;
  }
  return end === text.length ? text : text.slice(0, end);
}
