/**
 * Stdio MCP server that answers one tool call with its pid, then closes only its
 * input and keeps running: its output stays open, so nothing but a failed write
 * tells the client that the session is unusable.
 * // Usage: spawned as `bun deaf-stdio-server.ts`.
 */

import { closeSync, readSync, writeSync } from 'node:fs';

interface JsonRpcRequest {
  readonly id?: number | string;
  readonly method: string;
  readonly params?: { readonly protocolVersion?: string };
}

function reply(id: number | string, result: unknown): void {
  writeSync(1, `${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`);
}

/** Answers one message; false once the server stops reading. */
function answer({ id, method, params }: JsonRpcRequest): boolean {
  if (id === undefined) return true;
  if (method === 'initialize') {
    reply(id, {
      protocolVersion: params?.protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: 'deaf-stdio', version: '1.0.0' },
    });
    return true;
  }
  // Closed before the reply, so the client's next write cannot come first.
  closeSync(0);
  reply(id, { content: [{ type: 'text', text: String(process.pid) }] });
  return false;
}

const chunk = Buffer.alloc(64 * 1024);
let buffered = '';
let reading = true;
while (reading) {
  const size = readSync(0, chunk);
  if (size === 0) process.exit(0);
  buffered += chunk.toString('utf8', 0, size);
  const lines = buffered.split('\n');
  buffered = lines.pop() ?? '';
  for (const line of lines) reading &&= answer(JSON.parse(line) as JsonRpcRequest);
}
// Alive until its owner ends it; bounded so a failed test cannot leak it for long.
setTimeout(() => process.exit(0), 60_000);
