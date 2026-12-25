/**
 * What the hub does when an HTTP MCP server forgets its session, driven through
 * the real Local runtime: the next use reconnects, reads are repeated on the new
 * session, and a tool call is reported and never repeated.
 */

import { afterEach, describe, expect, it } from 'bun:test';
import { join } from 'node:path';

import { LOCAL_ENVIRONMENT_ID } from '@mangostudio/shared/environments';

import {
  closeAllMcpClients,
  getMcpClient,
  getMcpRuntimeStatus,
  listMcpToolsCached,
  readFromMcpServer,
} from '../../../../src/services/mcp/connection-manager';
import type { McpServerRuntimeConfig } from '../../../../src/services/mcp/types';
import {
  RestartableHttpMcpServer,
  type UnknownSessionAnswer,
} from '../../../support/fixtures/mcp/restartable-http-mcp-server';

const USER = 'mcp-restart-user';
/** Far above a healthy loopback call and below the row's own 10 s bound. */
const PROMPT_FAILURE_MS = 5_000;

function restartConfig(url: string): McpServerRuntimeConfig {
  return {
    id: 'restartable',
    slug: 'restartable',
    transport: 'http',
    command: null,
    args: [],
    env: {},
    url,
    timeoutMs: 10_000,
    secretSlot: 'primary',
    environmentId: LOCAL_ENVIRONMENT_ID,
  };
}

let server: RestartableHttpMcpServer | undefined;

afterEach(async () => {
  await closeAllMcpClients();
  await server?.stop();
  server = undefined;
});

async function connectedTo(answer: UnknownSessionAnswer) {
  server = new RestartableHttpMcpServer(answer);
  const config = restartConfig(server.url);
  const tools = await listMcpToolsCached(USER, config);
  expect(tools.map((tool) => tool.name)).toEqual(['before-restart']);
  return { server, config };
}

async function callAndFail(config: McpServerRuntimeConfig, tool: string): Promise<string> {
  const handle = await getMcpClient(USER, config);
  const outcome = await handle.callTool(tool, {}).then(
    (result) => `result: ${result.contentText}`,
    (error: unknown) => `failure: ${error instanceof Error ? error.message : String(error)}`
  );
  expect(outcome, `(mcp call): expected a failure | received: ${outcome}`).toStartWith('failure: ');
  return outcome;
}

describe('an HTTP MCP server that restarted', () => {
  it.each<UnknownSessionAnswer>(['not-found', 'bad-request-null-id', 'bad-request-foreign-id'])(
    'reports the first tool call and reconnects on the next use (%s)',
    async (answer) => {
      const { server, config } = await connectedTo(answer);
      server.restart(['after-restart']);

      const startedAt = performance.now();
      await callAndFail(config, 'before-restart');
      const elapsed = Math.round(performance.now() - startedAt);
      expect(
        elapsed,
        `(mcp call): expected a refusal within ${PROMPT_FAILURE_MS} ms | received: ${elapsed} ms`
      ).toBeLessThan(PROMPT_FAILURE_MS);
      expect(server.executed, 'expected the refused call to stay unrepeated').toEqual([]);
      const lost = getMcpRuntimeStatus(USER, config.id).status;
      expect(lost, `(mcp status): expected disconnected | received: ${lost}`).toBe('disconnected');

      const tools = await listMcpToolsCached(USER, config);
      expect(tools.map((tool) => tool.name)).toEqual(['after-restart']);
      const result = await (await getMcpClient(USER, config)).callTool('after-restart', {});
      expect(result.contentText).toBe('done');
      expect(server.initializeCount).toBe(2);
      expect(getMcpRuntimeStatus(USER, config.id).status).toBe('connected');
    }
  );

  it('repeats a read on the new session', async () => {
    const { server, config } = await connectedTo('not-found');
    server.restart(['after-restart']);

    const tools = await readFromMcpServer(USER, config, (handle) => handle.listTools());

    expect(tools.map((tool) => tool.name)).toEqual(['after-restart']);
    expect(server.initializeCount).toBe(2);
  });

  it('does not repeat a tool call that ran before the server died', async () => {
    const { server, config } = await connectedTo('not-found');
    server.crashDuringNextCall();

    await callAndFail(config, 'before-restart');

    expect(server.executed, 'expected exactly one execution').toEqual(['before-restart']);
    expect(getMcpRuntimeStatus(USER, config.id).status).toBe('disconnected');
  });
});

describe('a stdio MCP server that stops reading but keeps running', () => {
  // Windows reports the closed pipe only once the process ends.
  it.skipIf(process.platform === 'win32')('is started again on the next use', async () => {
    const config: McpServerRuntimeConfig = {
      ...restartConfig(''),
      id: 'deaf-stdio',
      slug: 'deaf-stdio',
      transport: 'stdio',
      command: process.execPath,
      args: [join(import.meta.dir, '../../../support/fixtures/mcp/deaf-stdio-server.ts')],
      url: null,
    };
    const first = await getMcpClient(USER, config);
    const { contentText: firstPid } = await first.callTool('close-input', {});

    await callAndFail(config, 'close-input');

    const status = getMcpRuntimeStatus(USER, config.id).status;
    expect(status, `(mcp status): expected disconnected | received: ${status}`).toBe(
      'disconnected'
    );
    const again = await (await getMcpClient(USER, config)).callTool('close-input', {});
    expect(again.contentText).not.toBe(firstPid);
  });
});
