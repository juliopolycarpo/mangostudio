import { describe, expect, it } from 'bun:test';

import { parseMcpImportSource } from '../../../../src/modules/mcp-servers/application/mcp-import-parser';
import { McpServerError } from '../../../../src/modules/mcp-servers/domain/mcp-server';

function parseOne(entry: unknown, key = 'server') {
  const entries = parseMcpImportSource(JSON.stringify({ mcpServers: { [key]: entry } }));
  expect(entries).toHaveLength(1);
  const first = entries[0];
  if (!first) throw new Error('unreachable');
  return first;
}

/* eslint-disable no-template-curly-in-string -- literal placeholders under test */
const PLACEHOLDER_SERVER = {
  command: '${HOME}/bin/bridge',
  args: ['--header', 'Authorization: Bearer ${TOKEN}'],
  env: { CACHE: '${HOME}/.cache' },
};
/* eslint-enable no-template-curly-in-string */

describe('parseMcpImportSource', () => {
  it('rejects sources that are not JSON objects', () => {
    expect(() => parseMcpImportSource('not json')).toThrow(McpServerError);
    expect(() => parseMcpImportSource('[1, 2]')).toThrow(McpServerError);
    expect(() => parseMcpImportSource('{"mcpServers": []}')).toThrow(McpServerError);
  });

  it('reads a file that starts with the byte-order mark Windows PowerShell 5.1 writes', () => {
    const entries = parseMcpImportSource('\uFEFF{"mcpServers":{"github":{"command":"bunx"}}}');

    expect(entries.map((entry) => entry.preview.key)).toEqual(['github']);
  });

  it('rejects unsupported or malformed portable document versions', () => {
    expect(() => parseMcpImportSource(JSON.stringify({ version: 2, mcpServers: {} }))).toThrow(
      'Unsupported MCP portability document version'
    );
    expect(() =>
      parseMcpImportSource(
        JSON.stringify({ version: 1, mcpServers: {}, 'x-mangostudio': { servers: [] } })
      )
    ).toThrow('Portable MCP document does not match the v1 schema');
  });

  it('parses a Claude Code shaped stdio entry with args and env', () => {
    const { preview, body } = parseOne({
      command: 'bunx',
      args: ['@modelcontextprotocol/server-github', '--verbose'],
      env: { GITHUB_TOKEN: 'literal-token' },
    });

    expect(preview).toMatchObject({
      key: 'server',
      slug: 'server',
      transport: 'stdio',
      command: 'bunx',
      action: 'create',
    });
    expect(body).toEqual({
      name: 'server',
      slug: 'server',
      transport: 'stdio',
      command: 'bunx',
      args: ['@modelcontextprotocol/server-github', '--verbose'],
      env: {},
      secretEnv: { GITHUB_TOKEN: 'literal-token' },
    });
  });

  it('parses a Cursor shaped url-only entry as http', () => {
    const { preview, body } = parseOne({ url: 'https://mcp.example.com/sse-less' });

    expect(preview).toMatchObject({ transport: 'http', action: 'create' });
    expect(body).toMatchObject({ transport: 'http', url: 'https://mcp.example.com/sse-less' });
  });

  it('parses a VS Code shaped source with a top-level servers key and explicit types', () => {
    const entries = parseMcpImportSource(
      JSON.stringify({
        servers: {
          local: { type: 'stdio', command: 'bun', args: ['run', 'server.ts'] },
          remote: { type: 'http', url: 'https://mcp.example.com/' },
        },
      })
    );

    expect(entries.map((entry) => entry.preview)).toMatchObject([
      { slug: 'local', transport: 'stdio', action: 'create' },
      { slug: 'remote', transport: 'http', action: 'create' },
    ]);
  });

  it('accepts a bare server map without a wrapper key', () => {
    const entries = parseMcpImportSource(JSON.stringify({ tools: { command: 'bun' } }));
    expect(entries.map((entry) => entry.preview)).toMatchObject([
      { slug: 'tools', transport: 'stdio', action: 'create' },
    ]);
  });

  it('keeps header values out of the preview, exposing names only', () => {
    const { preview, body } = parseOne({
      url: 'https://mcp.example.com/',
      headers: { Authorization: 'Bearer secret-token' },
    });

    expect(preview.headerNames).toEqual(['Authorization']);
    expect(JSON.stringify(preview)).not.toContain('secret-token');
    expect(body?.transport === 'http' && body.headers).toEqual({
      Authorization: 'Bearer secret-token',
    });
  });

  it('converts URL userinfo to a write-only header and rejects credential query values', () => {
    const embedded = parseOne({ url: 'https://user:url-password-sentinel@mcp.example.com/path' });
    expect(embedded.preview).toMatchObject({ url: 'https://mcp.example.com/path' });
    expect(JSON.stringify(embedded.preview)).not.toContain('url-password-sentinel');
    expect(embedded.body).toMatchObject({
      url: 'https://mcp.example.com/path',
      headers: { Authorization: 'Basic dXNlcjp1cmwtcGFzc3dvcmQtc2VudGluZWw=' },
    });

    const query = parseOne({ url: 'https://mcp.example.com/path?api_key=query-sentinel' });
    expect(query.preview).toMatchObject({ action: 'unsupported', reason: 'invalid-entry' });
    expect(JSON.stringify(query.preview)).not.toContain('query-sentinel');
  });

  it('loads portable metadata and reports unresolved secret names without values', () => {
    const [entry] = parseMcpImportSource(
      JSON.stringify({
        version: 1,
        mcpServers: { github: { type: 'stdio', command: 'bunx', env: { LOG_LEVEL: 'debug' } } },
        'x-mangostudio': {
          servers: {
            github: {
              name: 'GitHub tools',
              enabled: false,
              timeoutMs: 5000,
              secretEnvNames: ['GITHUB_TOKEN'],
              headerNames: [],
            },
          },
        },
      })
    );

    expect(entry?.body).toMatchObject({
      name: 'GitHub tools',
      enabled: false,
      timeoutMs: 5000,
      env: { LOG_LEVEL: 'debug' },
    });
    expect(entry?.secrets.references).toEqual([
      { kind: 'env', name: 'GITHUB_TOKEN', source: 'reference', required: true },
    ]);
    expect(JSON.stringify(entry?.preview)).not.toContain('GITHUB_TOKEN');
  });

  it('converts credential-shaped env literals to write-only secret input', () => {
    const entry = parseOne({
      command: 'bun',
      env: { LOG_LEVEL: 'debug', DATABASE_URL: 'postgres://user:password@example.com/db' },
    });

    expect(entry.body).toMatchObject({
      env: { LOG_LEVEL: 'debug' },
      secretEnv: { DATABASE_URL: 'postgres://user:password@example.com/db' },
    });
    expect(entry.secrets.references).toEqual([
      { kind: 'env', name: 'DATABASE_URL', source: 'literal', required: false },
    ]);
    expect(JSON.stringify(entry.preview)).not.toContain('password');
  });

  it('normalizes map keys into slugs and keeps the original key as the name', () => {
    const { preview } = parseOne({ command: 'bun' }, 'My GitHub_Tools!');
    expect(preview.slug).toBe('my-github-tools');
    expect(preview.name).toBe('My GitHub_Tools!');
    expect(preview.action).toBe('create');
  });

  it('imports an sse entry as http, which falls back to sse when it connects', () => {
    const { preview, body } = parseOne({ type: 'sse', url: 'https://mcp.example.com/sse' });

    expect(preview).toMatchObject({ action: 'create', transport: 'http' });
    expect(body).toMatchObject({ transport: 'http', url: 'https://mcp.example.com/sse' });
  });

  it('flags a websocket transport as unsupported, never guessing a fallback', () => {
    const ws = parseOne({ type: 'websocket', url: 'wss://mcp.example.com/' });

    expect(ws.preview).toMatchObject({ action: 'unsupported', reason: 'unsupported-transport' });
    expect(ws.body).toBeUndefined();
  });

  it.each([
    [{ command: 'bun', disabled: true }, false],
    [{ url: 'https://mcp.example.com/', disabled: true }, false],
    [{ command: 'bun', disabled: false }, true],
    [{ command: 'bun' }, undefined],
  ])('reads the on or off state of %j', (entry, enabled) => {
    expect(parseOne(entry).body?.enabled).toBe(enabled);
  });

  it('flags placeholder expansions in any string field', () => {
    // eslint-disable-next-line no-template-curly-in-string -- literal editor placeholder under test
    const env = parseOne({ command: 'bun', env: { TOKEN: '${GITHUB_TOKEN}' } });
    const header = parseOne({
      url: 'https://mcp.example.com/',
      // eslint-disable-next-line no-template-curly-in-string -- literal editor placeholder under test
      headers: { Authorization: 'Bearer ${input:token}' },
    });

    expect(env.preview).toMatchObject({
      action: 'unsupported',
      reason: 'placeholder-value',
      // eslint-disable-next-line no-template-curly-in-string -- literal editor placeholder under test
      detail: '${GITHUB_TOKEN}',
    });
    expect(header.preview).toMatchObject({ action: 'unsupported', reason: 'placeholder-value' });
  });

  it('takes the placeholders of a document MangoStudio exported as the stored text', () => {
    const [entry] = parseMcpImportSource(
      JSON.stringify({
        version: 1,
        mcpServers: { bridge: { type: 'stdio', ...PLACEHOLDER_SERVER } },
        'x-mangostudio': {
          servers: {
            bridge: {
              name: 'Bridge',
              enabled: true,
              timeoutMs: null,
              secretEnvNames: ['TOKEN'],
              headerNames: [],
            },
          },
        },
      })
    );

    expect(entry?.preview.reason).toBeUndefined();
    expect(entry?.body).toMatchObject(PLACEHOLDER_SERVER);
    expect(entry?.secrets.references).toEqual([
      { kind: 'env', name: 'TOKEN', source: 'reference', required: true },
    ]);
  });

  it('flags malformed entries instead of coercing them', () => {
    expect(parseOne('just a string').preview).toMatchObject({
      action: 'unsupported',
      reason: 'invalid-entry',
    });
    expect(parseOne({}).preview).toMatchObject({
      action: 'unsupported',
      reason: 'unsupported-transport',
    });
    expect(parseOne({ command: 'bun', args: [1, 2] }).preview).toMatchObject({
      action: 'unsupported',
      reason: 'invalid-entry',
    });
    expect(parseOne({ command: 'bun', env: { PORT: 3000 } }).preview).toMatchObject({
      action: 'unsupported',
      reason: 'invalid-entry',
    });
    expect(parseOne({ url: 'ftp://example.com/' }).preview).toMatchObject({
      action: 'unsupported',
      reason: 'invalid-entry',
    });
  });

  it('flags keys that cannot become a slug', () => {
    expect(parseOne({ command: 'bun' }, '!!!').preview).toMatchObject({
      action: 'unsupported',
      reason: 'invalid-slug',
    });
  });

  it('skips the second entry when two keys normalize to the same slug', () => {
    const entries = parseMcpImportSource(
      JSON.stringify({
        mcpServers: {
          'my-server': { command: 'bun' },
          'My Server': { command: 'deno' },
        },
      })
    );

    expect(entries.map((entry) => entry.preview)).toMatchObject([
      { slug: 'my-server', action: 'create' },
      { slug: 'my-server', action: 'skip-duplicate', reason: 'duplicate-in-source' },
    ]);
  });
});
