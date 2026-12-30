/**
 * End-to-end skills coverage: a full agentic turn discovers a skill from a
 * fixture source directory, advertises it in the system prompt, and lazily
 * loads its body, a bundled resource file, and a bundled script (run through
 * the real `bash` tool) — all against the real tools registry, skill-content
 * loader, and in-memory database. Only the model is scripted (a named fake
 * provider that drives the tool loop). The third-party source toggle is
 * exercised across turns to prove visibility follows user settings.
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { libraryLocationsFor } from '@mangostudio/shared/app-settings';
import { DEFAULT_PROFILE_ID } from '@mangostudio/shared/profiles';
import { withLibraryLocations } from '@mangostudio/shared/test-utils';

import { getDb } from '../../../../src/db/database';
import { loadConfigForTest } from '../../../../src/lib/config';
import {
  getAppSettings,
  updateAppSettings,
} from '../../../../src/modules/app-settings/application/app-settings-service';
import type { StreamEvent } from '../../../../src/modules/generation/application/stream-text-turn';
import { streamTextTurn } from '../../../../src/modules/generation/application/stream-text-turn';
import {
  resetSkillsCache,
  setThirdPartySkillDirsForTest,
} from '../../../../src/modules/skills/application/skill-discovery';
import { upsertToolSettings } from '../../../../src/modules/tool-settings/infrastructure/tool-settings-repository';
import { makeAgentProfile } from '../../../integration/routes/_respond-stream-helpers';
import { insertTestChat, insertTestUser, type UserFixture } from '../../../support/factories';
import {
  FakeAgentProvider,
  reply,
  toolCall,
  useProviderOverride,
} from '../../../support/providers/fake-agent-provider';
import { removeFixtureDirSync } from '../../../support/remove-fixture-dir';

const RESOLVED_MODEL = {
  modelId: 'skills-e2e-model',
  providerType: 'openai-compatible' as const,
  capabilities: { text: true, image: false, streaming: true, tools: true },
};

let user: UserFixture;
let skillsDir: string;
let agentsDir: string;

/** Scripts a skills turn: load the body, then a bundled file and a bundled script, then finish. */
function skillsTurnProvider(): FakeAgentProvider {
  return new FakeAgentProvider(function* (request, round) {
    if (round > 2) return yield* reply('Loaded the pdf-tools skill.');
    if (round === 1) {
      yield* toolCall('skill-body', 'skill', { name: 'pdf-tools' });
    } else {
      const body = JSON.parse(request.toolResults?.[0]?.result ?? '{}') as { baseDir: string };
      yield* toolCall('skill-file', 'skill', { name: 'pdf-tools', file: 'reference.md' });
      yield* toolCall('skill-script', 'bash', {
        command: 'bash scripts/hello.sh',
        cwd: body.baseDir,
      });
    }
    yield { type: 'turn_completed' };
  });
}

function writeSkill(root: string, slug: string, description: string): void {
  const dir = join(root, slug);
  mkdirSync(join(dir, 'scripts'), { recursive: true });
  writeFileSync(
    join(dir, 'SKILL.md'),
    `---\nname: ${slug}\ndescription: ${description}\n---\n\n# PDF instructions\n\nUse the reference and the bundled script.\n`,
    'utf8'
  );
  writeFileSync(join(dir, 'reference.md'), 'Reference: run pdftotext on the input.\n', 'utf8');
  const script = join(dir, 'scripts', 'hello.sh');
  writeFileSync(script, '#!/usr/bin/env bash\necho "hello from pdf-tools"\n', 'utf8');
  chmodSync(script, 0o755);
}

async function collectTurn(prompt: string): Promise<StreamEvent[]> {
  const events: StreamEvent[] = [];
  for await (const event of streamTextTurn(
    {
      chatId,
      userId: user.id,
      prompt,
      resolvedModel: RESOLVED_MODEL,
      resolvedAgentProfile: makeAgentProfile({
        toolNames: ['*'],
        toolsEnabled: true,
        role: 'both',
      }),
    },
    getDb()
  )) {
    events.push(event);
  }
  return events;
}

let chatId: string;

beforeEach(async () => {
  skillsDir = mkdtempSync(join(tmpdir(), 'mango-skills-turn-'));
  agentsDir = mkdtempSync(join(tmpdir(), 'mango-skills-turn-agents-'));
  loadConfigForTest({
    auth: { secret: 'test-secret-at-least-32-characters-long', url: 'http://localhost:3001' },
    database: { path: ':memory:' },
    skills: { dir: skillsDir },
  });
  setThirdPartySkillDirsForTest({ agents: agentsDir });
  resetSkillsCache();

  user = await insertTestUser();
  const chat = await insertTestChat(user.id);
  chatId = chat.id;
  // bash is opt-in; enable it so the skill's bundled script can run.
  await upsertToolSettings(getDb(), user.id, 'bash', { enabled: true, parameters: {} });
});

afterEach(() => {
  removeFixtureDirSync({ role: 'skills-turn', path: skillsDir });
  removeFixtureDirSync({ role: 'skills-turn', path: agentsDir });
  setThirdPartySkillDirsForTest(null);
  resetSkillsCache();
});

const installProvider = useProviderOverride();

describe('skills lazy-load end-to-end turn', () => {
  it('advertises a skill, loads its body, a bundled file, and runs a bundled script', async () => {
    writeSkill(skillsDir, 'pdf-tools', 'Work with PDF files — extract text and fill forms.');
    const provider = skillsTurnProvider();
    installProvider(provider);

    const events = await collectTurn('Help me with a PDF.');

    // Turn 1 advertised the skill in the system prompt before any load.
    const firstPrompt = provider.requests[0]?.systemPrompt ?? '';
    expect(firstPrompt).toContain('<available-skills>');
    expect(firstPrompt).toContain('pdf-tools');

    const results = events.filter((event) => event.type === 'tool_result');
    const bodyResult = results.find((event) => event.callId === 'skill-body');
    const body = bodyResult?.result as { body: string; baseDir: string; files: string[] };
    expect(bodyResult?.isError).toBe(false);
    expect(body.body).toContain('PDF instructions');
    expect(body.baseDir).toBe(join(skillsDir, 'pdf-tools'));
    expect(body.files).toEqual(expect.arrayContaining(['reference.md', 'scripts/hello.sh']));

    const fileResult = results.find((event) => event.callId === 'skill-file');
    expect((fileResult?.result as { content: string } | undefined)?.content).toContain('pdftotext');

    const scriptResult = results.find((event) => event.callId === 'skill-script');
    expect(scriptResult?.isError).toBe(false);
    expect((scriptResult?.result as { stdout: string } | undefined)?.stdout).toContain(
      'hello from pdf-tools'
    );

    expect(events.some((event) => event.type === 'done')).toBe(true);
  });

  it('flips third-party skill visibility across turns when the source toggle changes', async () => {
    writeSkill(agentsDir, 'agents-skill', 'A skill provided by the .agents directory.');
    const provider = new FakeAgentProvider(() => reply('ok'));
    installProvider(provider);

    // Third-party sources default off: the .agents skill is not advertised.
    await collectTurn('First turn.');
    expect(provider.requests[0]?.systemPrompt ?? '').not.toContain('agents-skill');

    const current = await getAppSettings(getDb(), user.id);
    await updateAppSettings(
      getDb(),
      user.id,
      withLibraryLocations(current, DEFAULT_PROFILE_ID, {
        ...libraryLocationsFor(current),
        home: {
          ...libraryLocationsFor(current).home,
          'agents-skills': true,
          'claude-skills': false,
        },
      })
    );
    resetSkillsCache();

    await collectTurn('Second turn.');
    expect(provider.requests[1]?.systemPrompt ?? '').toContain('agents-skill');
  });
});
