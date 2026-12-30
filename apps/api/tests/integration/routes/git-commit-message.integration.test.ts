import { afterEach, describe, expect, it } from 'bun:test';
import { realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { DEFAULT_APP_SETTINGS } from '@mangostudio/shared/app-settings';
import {
  type GenerateCommitMessageResponse,
  GenerateCommitMessageResponseSchema,
} from '@mangostudio/shared/git';
import Value from 'typebox/value';

import { getDb } from '../../../src/db/database';
import { updateAppSettings } from '../../../src/modules/app-settings/application/app-settings-service';
import { gitRoutes } from '../../../src/modules/git/http/git-routes';
import { SHORT_TEXT_GENERATION_TIMEOUT_MS } from '../../../src/services/providers/core/generation-deadline';
import { getProvider } from '../../../src/services/providers/core/provider-registry';
import type { TextGenerationRequest } from '../../../src/services/providers/types';
import { insertTestChat, insertTestConnector, insertTestUser } from '../../support/factories';
import { initFixtureRepository, runFixtureGit } from '../../support/git-repository';
import { createAuthenticatedApiTestApp } from '../../support/harness/create-api-test-app';
import { useProviderOverride } from '../../support/providers/fake-agent-provider';
import { useFixtureDirs } from '../../support/remove-fixture-dir';

const hasGit = Bun.which('git') !== null;
/** More than the 1 MiB of output the runtime captures from one Git command. */
const OVERSIZED_CONTENT = 'oversized filler\n'.repeat(100_000);
const capturedRequests: TextGenerationRequest[] = [];
let restoreAuth: (() => void) | null = null;
const installProvider = useProviderOverride();
let providerOutput = '';

async function createTempRepo(): Promise<string> {
  const path = await realpath(makeFixtureDir());
  await initFixtureRepository(path);
  return path;
}

async function seedCommit(workdir: string): Promise<void> {
  await writeFile(join(workdir, 'tracked.txt'), 'initial\n');
  await runFixtureGit(workdir, ['add', 'tracked.txt']);
  await runFixtureGit(workdir, ['commit', '-m', 'chore: seed repository']);
}

function installFakeProvider(): void {
  installProvider({
    ...getProvider('openai-compatible'),
    warmup: () => Promise.resolve(),
    generateText: (request) => {
      capturedRequests.push(request);
      return Promise.resolve({ text: providerOutput });
    },
  });
}

async function createRouteFixture(workdir: string, models = ['chat-model']) {
  const user = await insertTestUser();
  const chat = await insertTestChat(user.id, { workdir, textModel: 'chat-model' });
  await insertTestConnector(user.id, { enabledModels: models });
  const authenticated = createAuthenticatedApiTestApp(user, gitRoutes);
  restoreAuth = authenticated.restore;
  return { app: authenticated.app, chatId: chat.id, user };
}

function generateMessage(
  app: ReturnType<typeof createAuthenticatedApiTestApp>['app'],
  chatId: string,
  model?: string
) {
  return app.handle(
    new Request('http://localhost/git/commit-message', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chatId, ...(model ? { model } : {}) }),
    })
  );
}

afterEach(() => {
  restoreAuth?.();
  restoreAuth = null;
  providerOutput = '';
  capturedRequests.length = 0;
});

const makeFixtureDir = useFixtureDirs('git-commit-message');

describe('Git commit-message generation route', () => {
  it.skipIf(!hasGit)('uses the model the chat last used when none was picked', async () => {
    installFakeProvider();
    providerOutput = 'feat: add a file';
    const workdir = await createTempRepo();
    await writeFile(join(workdir, 'new.txt'), 'new\n');
    const { app, chatId } = await createRouteFixture(workdir, ['first-model', 'used-model']);
    await getDb().updateTable('chats').set({ textModel: null }).where('id', '=', chatId).execute();
    await getDb()
      .insertInto('messages')
      .values({
        id: `reply-${chatId}`,
        chatId,
        role: 'ai',
        text: 'Earlier answer',
        timestamp: Date.now() - 1000,
        isGenerating: 0,
        modelName: 'used-model',
        interactionMode: 'agent',
      })
      .execute();

    const response = await generateMessage(app, chatId);

    expect(response.status).toBe(200);
    expect(capturedRequests.map((request) => request.modelName)).toEqual(['used-model']);
  });

  it.skipIf(!hasGit)('uses only the staged diff and reports a clipped context', async () => {
    installFakeProvider();
    providerOutput = `Title: feat(git): generate commit messages.

Body:
Build the suggestion from the selected diff.`;
    const workdir = await createTempRepo();
    await seedCommit(workdir);
    await writeFile(
      join(workdir, 'tracked.txt'),
      `staged version\n${'staged filler\n'.repeat(2_000)}`
    );
    await runFixtureGit(workdir, ['add', 'tracked.txt']);
    await writeFile(join(workdir, 'tracked.txt'), 'unstaged version\n', { flag: 'a' });
    const { app, chatId, user } = await createRouteFixture(workdir);
    await updateAppSettings(getDb(), user.id, {
      ...DEFAULT_APP_SETTINGS,
      gitSettings: {
        ...DEFAULT_APP_SETTINGS.gitSettings,
        commitMessage: {
          ...DEFAULT_APP_SETTINGS.gitSettings.commitMessage,
          maxDiffKb: 16,
        },
      },
    });

    const response = await generateMessage(app, chatId);
    const payload = (await response.json()) as GenerateCommitMessageResponse;

    expect(response.status).toBe(200);
    expect(Value.Check(GenerateCommitMessageResponseSchema, payload)).toBe(true);
    expect(payload).toEqual({
      title: 'feat(git): generate commit messages',
      body: 'Build the suggestion from the selected diff.',
      truncated: true,
    });
    expect(capturedRequests).toHaveLength(1);
    expect(
      capturedRequests[0]?.timeoutMs,
      'expected the commit message call to carry the short generation budget'
    ).toBe(SHORT_TEXT_GENERATION_TIMEOUT_MS);
    expect(capturedRequests[0]?.prompt).toContain('Selected diff (staged)');
    expect(capturedRequests[0]?.prompt).toContain('staged version');
    expect(capturedRequests[0]?.prompt).not.toContain('unstaged version');
    expect(capturedRequests[0]?.prompt).toContain('[diff truncated]');
  });

  it.skipIf(!hasGit)(
    'uses worktree changes and untracked names when nothing is staged',
    async () => {
      installFakeProvider();
      providerOutput = 'fix(git): describe worktree changes';
      const workdir = await createTempRepo();
      await seedCommit(workdir);
      await writeFile(join(workdir, 'tracked.txt'), 'worktree version\n');
      await writeFile(join(workdir, 'new-file.txt'), 'untracked content is not sent\n');
      const { app, chatId } = await createRouteFixture(workdir);

      const response = await generateMessage(app, chatId);

      expect(response.status).toBe(200);
      expect(capturedRequests[0]?.prompt).toContain('Selected diff (unstaged)');
      expect(capturedRequests[0]?.prompt).toContain('worktree version');
      expect(capturedRequests[0]?.prompt).toContain(
        'Untracked files (content not included):\n- new-file.txt'
      );
      expect(capturedRequests[0]?.prompt).not.toContain('untracked content is not sent');
      expect(capturedRequests[0]?.prompt).toContain('chore: seed repository');
    }
  );

  it.skipIf(!hasGit)('ignores an unstaged diff the runtime cannot return', async () => {
    installFakeProvider();
    providerOutput = 'fix: describe the staged change';
    const workdir = await createTempRepo();
    await seedCommit(workdir);
    await writeFile(join(workdir, 'staged.txt'), 'staged content\n');
    await runFixtureGit(workdir, ['add', 'staged.txt']);
    await writeFile(join(workdir, 'tracked.txt'), OVERSIZED_CONTENT);
    const { app, chatId } = await createRouteFixture(workdir);

    const response = await generateMessage(app, chatId);

    expect(await response.json()).toMatchObject({
      title: 'fix: describe the staged change',
      truncated: false,
    });
    expect(capturedRequests[0]?.prompt).toContain('staged content');
  });

  it.skipIf(!hasGit)('summarizes a selected diff the runtime cannot return', async () => {
    installFakeProvider();
    providerOutput = 'chore: regenerate the data';
    const workdir = await createTempRepo();
    await seedCommit(workdir);
    await writeFile(join(workdir, 'tracked.txt'), OVERSIZED_CONTENT);
    const { app, chatId } = await createRouteFixture(workdir);

    const response = await generateMessage(app, chatId);

    expect(await response.json()).toMatchObject({
      title: 'chore: regenerate the data',
      truncated: true,
    });
    expect(capturedRequests[0]?.prompt).toContain('The diff is too large to include.');
    expect(capturedRequests[0]?.prompt).toMatch(/tracked\.txt \| \d+ /);
  });

  it.skipIf(!hasGit)('generates in a repository without HEAD', async () => {
    installFakeProvider();
    providerOutput = 'feat: add first file';
    const workdir = await createTempRepo();
    await writeFile(join(workdir, 'first.txt'), 'first content\n');
    await runFixtureGit(workdir, ['add', 'first.txt']);
    const { app, chatId } = await createRouteFixture(workdir);

    const response = await generateMessage(app, chatId);

    expect(response.status).toBe(200);
    expect(capturedRequests[0]?.prompt).toContain('Recent commit subjects:\n- (no commits yet)');
  });

  it.skipIf(!hasGit)(
    'resolves request, preference, and chat models in priority order',
    async () => {
      installFakeProvider();
      providerOutput = 'feat(git): resolve generation model';
      const workdir = await createTempRepo();
      await seedCommit(workdir);
      await writeFile(join(workdir, 'tracked.txt'), 'changed\n');
      const { app, chatId, user } = await createRouteFixture(workdir, [
        'chat-model',
        'preferred-model',
        'request-model',
      ]);
      await updateAppSettings(getDb(), user.id, {
        ...DEFAULT_APP_SETTINGS,
        gitSettings: {
          ...DEFAULT_APP_SETTINGS.gitSettings,
          commitMessage: {
            ...DEFAULT_APP_SETTINGS.gitSettings.commitMessage,
            preferredModel: 'preferred-model',
            systemPrompt: 'Custom commit-message prompt.',
          },
        },
      });

      expect((await generateMessage(app, chatId, 'request-model')).status).toBe(200);
      expect((await generateMessage(app, chatId)).status).toBe(200);
      await updateAppSettings(getDb(), user.id, {
        ...DEFAULT_APP_SETTINGS,
        gitSettings: {
          ...DEFAULT_APP_SETTINGS.gitSettings,
          commitMessage: {
            ...DEFAULT_APP_SETTINGS.gitSettings.commitMessage,
            preferredModel: '',
          },
        },
      });
      expect((await generateMessage(app, chatId)).status).toBe(200);

      expect(capturedRequests.map((request) => request.modelName)).toEqual([
        'request-model',
        'preferred-model',
        'chat-model',
      ]);
      expect(capturedRequests[0]?.systemPrompt).toBe('Custom commit-message prompt.');
    }
  );

  it.skipIf(!hasGit)('returns a typed error for empty model output', async () => {
    installFakeProvider();
    providerOutput = '  \n\n';
    const workdir = await createTempRepo();
    await seedCommit(workdir);
    await writeFile(join(workdir, 'tracked.txt'), 'changed\n');
    const { app, chatId } = await createRouteFixture(workdir);

    const response = await generateMessage(app, chatId);

    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ code: 'GENERATION_EMPTY' });
  });

  async function refusedByProvider(message: string) {
    installProvider({
      ...getProvider('openai-compatible'),
      warmup: () => Promise.resolve(),
      generateText: () => Promise.reject(new Error(message)),
    });
    const workdir = await createTempRepo();
    await seedCommit(workdir);
    await writeFile(join(workdir, 'tracked.txt'), 'changed\n');
    const { app, chatId } = await createRouteFixture(workdir);
    const response = await generateMessage(app, chatId);
    return { status: response.status, body: (await response.json()) as { error: string } };
  }

  it.skipIf(!hasGit)("passes on the provider's reason without the secrets in it", async () => {
    const { status, body } = await refusedByProvider(
      '401 Incorrect API key: sk-proj-abcdef123456 at https://ada:hunter2@gateway.example/v1?key=t0ps3cret'
    );

    expect(body).toMatchObject({
      error: '401 Incorrect API key: [key] at https://gateway.example/v1',
      code: 'PROVIDER_ERROR',
    });
    expect(status).toBe(502);
  });

  it.skipIf(!hasGit)('cuts a page that a gateway answered with', async () => {
    const { body } = await refusedByProvider(`502 Bad Gateway ${'<p>'.repeat(5_000)}`);

    expect(body.error).toStartWith('502 Bad Gateway <p>');
    expect(body.error).toHaveLength(500);
  });
});
