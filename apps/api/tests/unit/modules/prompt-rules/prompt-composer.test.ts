import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';

import type { PromptSettings } from '@mangostudio/shared/prompt-rules';

import { composeTextTurnRules } from '../../../../src/modules/prompt-rules/application/prompt-composer';
import { moduleMockerFor } from '../../../support/mocks/module-mocks';

const mockModule = moduleMockerFor(import.meta.dir);

function makeSettings(overrides?: Partial<PromptSettings>): PromptSettings {
  return {
    textSystemPrompt: '',
    imageSystemPrompt: '',
    agentsMd: {
      id: 'agentsMd',
      label: 'AGENTS.md',
      path: '~/.mango/AGENTS.md',
      enabled: false,
      injectionRole: 'system',
      sendFrequency: 'first-turn',
    },
    claudeMd: {
      id: 'claudeMd',
      label: 'CLAUDE.md',
      path: '~/.claude/CLAUDE.md',
      enabled: false,
      injectionRole: 'system',
      sendFrequency: 'first-turn',
    },
    customRules: [],
    ...overrides,
  };
}

let fileContents: Map<string, string | null> = new Map();
/** Fixed files the fake resolver was asked for, in order. */
let fixedKindsLoaded: string[] = [];

/** Where the fake registry "resolves" each fixed file; the stored setting path is only a label. */
const FAKE_FIXED_FILE_KEYS: Record<string, string> = {
  agents: '~/.mango/AGENTS.md',
  claude: '~/.claude/CLAUDE.md',
};

// The registry restores the module after every test, so it is faked again before each one.
beforeEach(async () => {
  fileContents = new Map();
  fixedKindsLoaded = [];
  await mockModule('../../../../src/modules/prompt-rules/application/rule-file-resolver', () => ({
    loadRuleFileContent: (path: string) => {
      if (fileContents.has(path)) return fileContents.get(path) ?? null;
      return null;
    },
    loadFixedRuleFileContent: (kind: string) => {
      fixedKindsLoaded.push(kind);
      const key = FAKE_FIXED_FILE_KEYS[kind] ?? '';
      return fileContents.get(key) ?? null;
    },
  }));
});

afterEach(() => {
  mock.restore();
});

describe('composeTextTurnRules', () => {
  const rule = (
    name: string,
    injectionRole: 'system' | 'user',
    sendFrequency: 'first-turn' | 'every-turn'
  ) => {
    fileContents.set(`/${name}.md`, `${name} text`);
    return {
      id: name,
      label: name,
      path: `/${name}.md`,
      enabled: true,
      injectionRole,
      sendFrequency,
    };
  };
  const block = (name: string) =>
    `<mangostudio-rule-file label="${name}" path="/${name}.md">\n${name} text\n</mangostudio-rule-file label="${name}" path="/${name}.md">`;

  /** A built-in file, enabled, with its content as the fake registry finds it. */
  const builtIn = (
    key: 'agentsMd' | 'claudeMd',
    injectionRole: 'system' | 'user',
    sendFrequency: 'first-turn' | 'every-turn' = 'first-turn'
  ) => {
    const setting = { ...makeSettings()[key], enabled: true, injectionRole, sendFrequency };
    fileContents.set(setting.path, `${setting.label} text`);
    return setting;
  };
  const builtInBlock = ({ label, path }: { label: string; path: string }) =>
    `<mangostudio-rule-file label="${label}" path="${path}">\n${label} text\n</mangostudio-rule-file label="${label}" path="${path}">`;
  const wrapped = (blocks: string) =>
    `<mangostudio-rule-context>\n${blocks}\n</mangostudio-rule-context>\n\nHello`;

  it('puts every system rule in the stable system prompt on every turn', () => {
    const settings = makeSettings({
      customRules: [rule('once', 'system', 'first-turn'), rule('always', 'system', 'every-turn')],
    });
    for (const isFirstTurn of [true, false]) {
      const rules = composeTextTurnRules({ settings, baseSystemPrompt: 'Base.', isFirstTurn });

      expect(rules.stableSystemPrompt).toBe(`Base.\n\n${block('once')}\n\n${block('always')}`);
    }
  });

  it('sends every user rule and keeps only the first-turn ones for replay', () => {
    const rules = composeTextTurnRules({
      settings: makeSettings({
        customRules: [rule('once', 'user', 'first-turn'), rule('always', 'user', 'every-turn')],
      }),
      baseSystemPrompt: undefined,
      isFirstTurn: true,
    });

    expect(rules.toProviderPrompt('Hello')).toBe(wrapped(`${block('once')}\n\n${block('always')}`));
    expect(rules.toReplayPrompt('Hello')).toBe(wrapped(block('once')));
    expect(rules.stableSystemPrompt).toBeUndefined();
  });

  it('splits built-in and custom files between the system prompt and the user prompt', () => {
    const agentsMd = builtIn('agentsMd', 'system');
    const claudeMd = builtIn('claudeMd', 'user');
    const rules = composeTextTurnRules({
      settings: makeSettings({
        agentsMd,
        claudeMd,
        customRules: [rule('mine', 'user', 'first-turn')],
      }),
      baseSystemPrompt: 'Base.',
      isFirstTurn: true,
    });

    expect(rules.stableSystemPrompt).toBe(`Base.\n\n${builtInBlock(agentsMd)}`);
    expect(rules.toProviderPrompt('Hello')).toBe(
      wrapped(`${builtInBlock(claudeMd)}\n\n${block('mine')}`)
    );
  });

  it('sends only the every-turn user rules after the first turn', () => {
    const rules = composeTextTurnRules({
      settings: makeSettings({
        customRules: [rule('once', 'user', 'first-turn'), rule('always', 'user', 'every-turn')],
      }),
      baseSystemPrompt: 'Base.',
      isFirstTurn: false,
    });

    expect(rules.stableSystemPrompt).toBe('Base.');
    expect(rules.toProviderPrompt('Hello')).toBe(wrapped(block('always')));
  });

  it('starts with the first system rule when there is no base prompt', () => {
    for (const baseSystemPrompt of ['', undefined]) {
      const rules = composeTextTurnRules({
        settings: makeSettings({ customRules: [rule('once', 'system', 'first-turn')] }),
        baseSystemPrompt,
        isFirstTurn: true,
      });

      expect(rules.stableSystemPrompt).toBe(block('once'));
    }
  });

  it('reads built-in files through the registry kind and custom files through their path', () => {
    const agentsMd = builtIn('agentsMd', 'system');
    // A stored path that points elsewhere must not redirect a built-in file.
    const claudeMd = { ...builtIn('claudeMd', 'system'), path: '/mine.md' };
    const rules = composeTextTurnRules({
      settings: makeSettings({
        agentsMd,
        claudeMd,
        customRules: [rule('mine', 'system', 'first-turn')],
      }),
      baseSystemPrompt: undefined,
      isFirstTurn: true,
    });

    expect(fixedKindsLoaded, '(fixed kinds loaded via the registry)').toEqual(['agents', 'claude']);
    expect(rules.stableSystemPrompt).toBe(
      [builtInBlock(agentsMd), builtInBlock(claudeMd), block('mine')].join('\n\n')
    );
  });

  it('changes nothing with every rule disabled', () => {
    const rules = composeTextTurnRules({
      settings: makeSettings(),
      baseSystemPrompt: 'Base.',
      isFirstTurn: true,
    });

    expect(rules.stableSystemPrompt).toBe('Base.');
    expect(rules.toProviderPrompt('Hello')).toBe('Hello');
    expect(fixedKindsLoaded).toEqual([]);
  });

  it('changes nothing without settings or with an unreadable file', () => {
    const unreadable = rule('gone', 'system', 'every-turn');
    fileContents.delete('/gone.md');
    for (const settings of [undefined, makeSettings({ customRules: [unreadable] })]) {
      const rules = composeTextTurnRules({
        settings,
        baseSystemPrompt: 'Base.',
        isFirstTurn: true,
      });

      expect(rules.stableSystemPrompt).toBe('Base.');
      expect(rules.toProviderPrompt('Hello')).toBe('Hello');
      expect(rules.toReplayPrompt('Hello')).toBe('Hello');
    }
  });
});
