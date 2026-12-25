/**
 * What a turn of a built-in agent nobody saved asks of MCP servers: the three
 * steps that need the agent (its profile, its provider definitions, the list of
 * subagents) may reach only the servers of the chat's environment, once each.
 */
import { afterEach, describe, expect, it } from 'bun:test';

import { LOCAL_ENVIRONMENT_ID } from '@mangostudio/shared/environments';
import type { RuntimeCapabilityManifest } from '@mangostudio/shared/runtime-contract';

import { getDb } from '../../../../src/db/database';
import { getAgentProfile } from '../../../../src/modules/agents/application/agent-settings-service';
import { appendSubagentsPromptSection } from '../../../../src/modules/agents/application/subagents-prompt-section';
import { resolveAgentRuntime } from '../../../../src/modules/generation/application/resolve-agent-runtime';
import { upsertToolSettings } from '../../../../src/modules/tool-settings/infrastructure/tool-settings-repository';
import {
  closeAllMcpClients,
  setMcpClientConnectorForTest,
} from '../../../../src/services/mcp/connection-manager';
import { makeFakeMcpHandle } from '../../../support/fixtures/mcp/fake-handle';

const RUNTIME_MANIFEST: RuntimeCapabilityManifest = {
  platform: 'linux',
  arch: 'x64',
  pathStyle: 'posix',
  homeDir: '/home/tester',
  shells: ['bash'],
  git: { available: true },
  features: {
    tools: true,
    git: true,
    probing: false,
    mcp: true,
    library: false,
    checkpoints: true,
  },
};

const OTHER_ENVIRONMENT_ID = 'env-other-machine';

async function insertServer(userId: string, slug: string, environmentId: string): Promise<void> {
  const now = Date.now();
  await getDb()
    .insertInto('mcp_servers')
    .values({
      id: `${userId}-${slug}`,
      userId,
      name: `Server ${slug}`,
      slug,
      transport: 'stdio',
      environmentId,
      command: 'bun',
      argsJson: '[]',
      envJson: '{}',
      url: null,
      enabled: 1,
      timeoutMs: null,
      createdAt: now,
      updatedAt: now,
    })
    .execute();
}

/** Counts what each server is asked. A `broken` server connects and never lists. */
class CountingMcpServers {
  readonly connects: string[] = [];
  readonly listings: string[] = [];

  install(): void {
    setMcpClientConnectorForTest((config) => {
      this.connects.push(config.slug);
      return Promise.resolve(
        makeFakeMcpHandle({
          listTools: () => {
            this.listings.push(config.slug);
            if (config.slug === 'broken') return Promise.reject(new Error('no answer'));
            return Promise.resolve(
              ['ping', 'pong'].map((name) => ({ name, description: '', inputSchema: {} }))
            );
          },
        })
      );
    });
  }
}

/** The steps `resolveTurnContext` takes that read the agent. */
async function resolveTurn(userId: string) {
  const profile = await getAgentProfile(getDb(), userId, 'default');
  const runtime = await resolveAgentRuntime({
    db: getDb(),
    userId,
    provider: 'openai',
    profile,
    runtimeManifest: RUNTIME_MANIFEST,
    environmentId: LOCAL_ENVIRONMENT_ID,
  });
  const prompt = await appendSubagentsPromptSection(
    getDb(),
    userId,
    undefined,
    runtime.profile,
    runtime.allowedToolNames
  );
  return { runtime, prompt };
}

afterEach(async () => {
  setMcpClientConnectorForTest(null);
  await closeAllMcpClients();
});

describe('MCP listings of one turn', () => {
  it('lists each server of the chat environment once and no server of another', async () => {
    const userId = 'user-turn-mcp-listing';
    await insertServer(userId, 'here', LOCAL_ENVIRONMENT_ID);
    await insertServer(userId, 'broken', LOCAL_ENVIRONMENT_ID);
    await insertServer(userId, 'elsewhere', OTHER_ENVIRONMENT_ID);
    await upsertToolSettings(getDb(), userId, 'mcp__here__pong', {
      enabled: false,
      parameters: {},
    });
    const servers = new CountingMcpServers();
    servers.install();

    const { runtime, prompt } = await resolveTurn(userId);

    expect(prompt).toContain('- explore');
    expect([...servers.connects].sort()).toEqual(['broken', 'here']);
    expect([...servers.listings].sort()).toEqual(['broken', 'here']);
    expect(runtime.allowedToolNames.has('mcp__here__ping')).toBe(true);
    expect(runtime.allowedToolNames.has('mcp__here__pong')).toBe(false);
  });
});
