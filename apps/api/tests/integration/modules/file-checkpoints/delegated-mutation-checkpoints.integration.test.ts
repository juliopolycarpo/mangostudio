/**
 * A subagent's file mutations belong to the turn that delegated them.
 *
 * `executeSubagentTools` hands the parent's `assistantMessageId` down into the
 * subagent's `ToolContext`, which is the only thing keying a delegated write to
 * the manifest the Revert affordance reads. Nothing else asserts it: the type
 * checker is satisfied by a field that is simply never passed, and a row under
 * the subagent's own message id would look like a successful checkpoint while
 * silently removing the write from the parent's revert.
 *
 * So this drives `runSubagentTurn` end to end against a real database, a real
 * temp workdir, real agent profiles and the real tool registry — only the model
 * is a fixture — and asserts the row's **key**, plus that reverting the parent
 * message actually undoes the write.
 *
 * Deliberately no `mock.module`: every test file in a run shares one module
 * graph, and `mock.restore()` does not undo a module mock, so one left behind
 * here rewires unrelated suites later in the same run. The provider is
 * substituted through the registry that production itself uses.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { MultiAgentSettings } from '@mangostudio/shared/app-settings';
import { LOCAL_ENVIRONMENT_ID } from '@mangostudio/shared/environments';

import { getDb } from '../../../../src/db/database';
import {
  getAgentProfile,
  updateAgentProfile,
} from '../../../../src/modules/agents/application/agent-settings-service';
import { revertMessageFileCheckpoints } from '../../../../src/modules/file-checkpoints/application/revert-message-checkpoints';
import { runSubagentTurn } from '../../../../src/modules/generation/application/subagent-runner';
import { upsertToolSettings } from '../../../../src/modules/tool-settings/infrastructure/tool-settings-repository';
import type { AgentEvent } from '../../../../src/services/providers/types';
import { registerTools } from '../../../../src/services/tools/register-tools';
import { bashPath } from '../../../support/bash-path';
import {
  type ChatFixture,
  insertTestChat,
  insertTestConnector,
  insertTestMessage,
  type UserFixture,
} from '../../../support/factories';
import { insertUserWithLocalRuntime } from '../../../support/fixtures/local-runtime-user';
import {
  FakeAgentProvider,
  reply,
  toolCall,
  useProviderOverride,
} from '../../../support/providers/fake-agent-provider';
import { removeFixtureDirSync } from '../../../support/remove-fixture-dir';
import { isShellAvailable } from '../../../support/shell-availability';

const hasBash = isShellAvailable('bash');
const MODEL_ID = 'delegated-checkpoints-model';
const PARENT_AGENT_ID = 'default';
const SUBAGENT_ID = 'explore';

type ScriptedCall = { name: string; args: Record<string, unknown> };

let tempDir: string;
let chat: ChatFixture;
let parentMessageId: string;

registerTools();

const installProvider = useProviderOverride();

/**
 * Emits one tool call, then a summary once its result comes back — the minimum
 * shape `runSubagentStreamLoop` needs to reach `executeSubagentTools` and then
 * terminate.
 */
function singleCallProvider(call: ScriptedCall): FakeAgentProvider {
  return new FakeAgentProvider(function* (request) {
    if (request.toolResults) return yield* reply('Done.');
    yield* toolCall('sub-call-1', call.name, call.args);
    yield { type: 'turn_completed' };
  });
}

const multiAgentSettings: MultiAgentSettings = {
  enabled: true,
  traceVisibility: 'full',
  maxDepth: 2,
  maxSubagentCalls: 5,
  timeoutMs: 30_000,
  defaultMaxTurns: 3,
};

/** Both built-in agents, stored the way the settings UI stores them. */
async function configureAgents(userId: string, subagentToolNames: string[]): Promise<void> {
  await updateAgentProfile(getDb(), userId, SUBAGENT_ID, {
    name: 'Explore',
    description: '',
    role: 'subagent',
    systemPrompt: 'Do exactly what you are asked.',
    toolNames: subagentToolNames,
    toolsEnabled: true,
    subagentIds: [],
    metadata: {},
  });
  await updateAgentProfile(getDb(), userId, PARENT_AGENT_ID, {
    name: 'Default',
    description: '',
    role: 'both',
    systemPrompt: 'Delegate writes.',
    toolNames: ['delegate_to_agent'],
    toolsEnabled: true,
    subagentIds: [SUBAGENT_ID],
    metadata: {},
  });
}

/** `bash` is opt-in, so a subagent only gets it from a stored user setting. */
async function enableShellForUser(userId: string): Promise<void> {
  await upsertToolSettings(getDb(), userId, 'bash', {
    enabled: true,
    parameters: {
      timeoutSeconds: 10,
      maxOutputBytes: 10_000,
      allowedEnvVars: [],
      deniedEnvVars: [],
    },
  });
}

// One user, and one Local runtime connection, for the whole file — the
// helper's doc comment carries the rationale.
let user: UserFixture;

beforeAll(async () => {
  user = await insertUserWithLocalRuntime();
});

beforeEach(async () => {
  tempDir = mkdtempSync(join(tmpdir(), 'delegated-checkpoints-test-'));
  chat = await insertTestChat(user.id);
  // `resolveModel` needs a connector row enabling MODEL_ID, or the turn rejects
  // the model as unavailable before any tool runs.
  await insertTestConnector(user.id, { enabledModels: [MODEL_ID] });
  parentMessageId = await insertTestMessage(chat.id, { role: 'ai' });
});

afterEach(() => {
  removeFixtureDirSync({ role: 'delegated-mutation-checkpoints', path: tempDir });
});

async function delegate(
  call: ScriptedCall,
  subagentToolNames: string[],
  { provider = singleCallProvider(call), timeoutMs = multiAgentSettings.timeoutMs } = {}
) {
  await configureAgents(chat.userId, subagentToolNames);
  installProvider(provider);
  return await runSubagentTurn({
    db: getDb(),
    userId: chat.userId,
    chatId: chat.id,
    environmentId: LOCAL_ENVIRONMENT_ID,
    assistantMessageId: parentMessageId,
    workdir: tempDir,
    parentAgentProfile: await getAgentProfile(getDb(), chat.userId, PARENT_AGENT_ID),
    parentModelName: MODEL_ID,
    settings: { ...multiAgentSettings, timeoutMs },
    request: { agentId: SUBAGENT_ID, task: 'Do the thing.' },
    depth: 0,
  });
}

describe('delegated file mutations', () => {
  it('checkpoints a subagent write against the delegating message, and reverts it', async () => {
    const path = join(tempDir, 'written-by-subagent.txt');
    const result = await delegate(
      { name: 'write_file', args: { path, content: 'from the subagent\n' } },
      ['write_file']
    );

    expect(result.status).toBe('completed');
    expect(await Bun.file(path).text()).toBe('from the subagent\n');

    const rows = await getDb()
      .selectFrom('file_checkpoints')
      .selectAll()
      .where('chatId', '=', chat.id)
      .execute();

    // The assertion that matters. A row keyed on the subagent's own message id
    // would still be a checkpoint — just not one the parent's revert can see.
    expect(rows.map((row) => row.messageId)).toEqual([parentMessageId]);
    expect(rows[0]?.op).toBe('create');
    expect(rows[0]?.path).toBe(path);

    expect(await revertMessageFileCheckpoints(getDb(), chat.id, parentMessageId)).toEqual({
      revertedFiles: 1,
      uncheckpointedSources: [],
    });
    expect(existsSync(path)).toBe(false);
  });

  it.skipIf(!hasBash)(
    'reports a subagent shell command against the delegating message',
    async () => {
      await enableShellForUser(chat.userId);
      const path = join(tempDir, 'written-by-subagent-shell.txt');
      const result = await delegate(
        {
          name: 'bash',
          args: { command: `printf 'from the subagent\\n' > ${bashPath(path)}`, cwd: null },
        },
        ['bash']
      );

      expect(result.status).toBe('completed');
      expect(existsSync(path)).toBe(true);

      // Delegation does not launder an unsnapshotted write into a clean revert:
      // the parent turn owns what it delegated, uncovered writes included.
      expect(await revertMessageFileCheckpoints(getDb(), chat.id, parentMessageId)).toEqual({
        revertedFiles: 0,
        uncheckpointedSources: ['shell'],
      });
      expect(existsSync(path)).toBe(true);
    }
  );
});

describe('a subagent that fails after it changed a file', () => {
  const endings: Array<{
    how: string;
    status: string;
    error: string;
    timeoutMs?: number;
    end: () => AsyncGenerator<AgentEvent>;
  }> = [
    {
      how: 'a provider error event',
      status: 'failed',
      error: 'Model overloaded.',
      end: async function* () {
        await Promise.resolve();
        yield { type: 'turn_error', error: 'Model overloaded.' };
      },
    },
    {
      how: 'a thrown provider error',
      status: 'failed',
      error: 'Connection reset.',
      // eslint-disable-next-line require-yield -- The stream breaks before its next event.
      end: async function* () {
        await Promise.resolve();
        throw new Error('Connection reset.');
      },
    },
    {
      how: 'the time limit',
      status: 'timeout',
      error: 'Subagent timed out after 1500ms.',
      timeoutMs: 1500,
      // eslint-disable-next-line require-yield -- The provider never answers.
      end: async function* () {
        await new Promise(() => undefined);
      },
    },
  ];

  it.each(endings)('reports the tool and the text before $how', async (ending) => {
    const path = join(tempDir, 'a.txt');
    const call = { name: 'write_file', args: { path, content: 'kept\n' } };
    const provider = new FakeAgentProvider(async function* (request) {
      if (request.toolResults) return yield* ending.end();
      yield { type: 'assistant_text_delta', text: 'Writing a.txt first.' };
      yield* toolCall('sub-call-1', call.name, call.args);
      yield { type: 'turn_completed' };
    });

    const result = await delegate(call, ['write_file'], {
      provider,
      timeoutMs: ending.timeoutMs,
    });

    expect(await Bun.file(path).text()).toBe('kept\n');
    const summary = `${ending.error}\nTools executed: write_file.\nText before the failure:\nWriting a.txt first.`;
    const tools = [{ callId: 'sub-call-1', name: 'write_file' }];
    expect(result).toMatchObject({
      status: ending.status,
      error: { message: ending.error },
      summary,
      toolCallCount: 1,
      tools,
      trace: { summary, toolCallCount: 1, tools, error: ending.error },
    });
  });
});
