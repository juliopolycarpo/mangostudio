import { describe, expect, it } from 'bun:test';

import type { AgentCliStatus } from '@mangostudio/shared/environments';

import { authStateFrom } from '../../../../src/modules/external-agents/domain/cli-status-mapping';

/** A scan of a machine whose `targetId` CLI has no config home yet. */
function statusWithoutConfigHome(targetId: AgentCliStatus['targetId']): AgentCliStatus {
  return {
    id: targetId === 'mangostudio' ? 'mangostudio' : targetId,
    health: 'warn',
    installations: [],
    findings: [{ code: 'config-home-missing' }],
    installable: false,
    probedAtMs: 0,
    targetId,
    configHome: '/home/tester/.config-home',
    configHomeExists: false,
    authenticated: false,
    authSignal: 'unknown',
    locations: [],
  };
}

describe('authStateFrom for a target whose sign-in is never probed', () => {
  it('keeps the Antigravity CLI unknown when its config home is absent, not signed out', () => {
    // Its sign-in lives in the OS keyring, so a missing `~/.gemini` says nothing about it.
    expect(
      authStateFrom(statusWithoutConfigHome('antigravity')),
      'expected unknown for antigravity with no config home'
    ).toBe('unknown');
  });

  it('still reads a missing config home as signed out for a target that keeps its sign-in there', () => {
    expect(authStateFrom(statusWithoutConfigHome('codex'))).toBe('signed-out');
  });

  it('keeps Claude Code, whose credentials may live in a keychain, unknown', () => {
    expect(authStateFrom(statusWithoutConfigHome('claude'))).toBe('unknown');
  });
});
