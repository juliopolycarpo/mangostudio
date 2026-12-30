import { expect, test } from 'bun:test';

import { Value } from 'typebox/value';

import { externalAgentLoginCommand } from '../../src/external-agents/login';
import login from '../../src/external-agents/login.json';
import { RuntimeTerminalOpenParamsSchema } from '../../src/runtime-contract/methods/terminal';
import { TerminalOpenBodySchema } from '../../src/terminal/schemas';

test('the displayed login command is the descriptor the runtime launches', () => {
  for (const target of ['codex', 'cursor', 'claude', 'antigravity'] as const) {
    expect(externalAgentLoginCommand(target)).toBe(
      [login[target].program, ...login[target].args].join(' ')
    );
  }
});

test('the Antigravity CLI signs in with its documented ACP login argv and nothing more', () => {
  // `agy acp --login` is the documented sign-in; any other flag would step outside the
  // surface the vendor's terms allow a third-party host to drive.
  expect(login.antigravity).toEqual({ program: 'agy', args: ['acp', '--login'] });
  expect(externalAgentLoginCommand('antigravity')).toBe('agy acp --login');
});

test('login target is an additive optional field with a closed product identity', () => {
  const base = { sessionId: 'one', cols: 80, rows: 24 };
  expect(Value.Check(RuntimeTerminalOpenParamsSchema, base)).toBe(true);
  expect(Value.Check(RuntimeTerminalOpenParamsSchema, { ...base, loginTarget: 'cursor' })).toBe(
    true
  );
  expect(
    Value.Check(RuntimeTerminalOpenParamsSchema, { ...base, loginTarget: 'antigravity' })
  ).toBe(true);
  expect(
    Value.Check(RuntimeTerminalOpenParamsSchema, { ...base, loginTarget: 'cursor; evil' })
  ).toBe(false);
});

test('shell-only and descriptor-login requests preserve the public request contract', () => {
  expect(Value.Check(TerminalOpenBodySchema, { environmentId: 'workshop', shell: 'bash' })).toBe(
    true
  );
  expect(
    Value.Check(TerminalOpenBodySchema, { environmentId: 'workshop', loginTarget: 'cursor' })
  ).toBe(true);
});
