import { describe, expect, it } from 'bun:test';

import { resolveRunnerAgentId } from '../../../../src/modules/chats/domain/chat-runner';

describe('resolveRunnerAgentId', () => {
  it('reads the agent of the persisted runner', () => {
    expect(resolveRunnerAgentId({ kind: 'mangostudio', agentId: 'explore' })).toBe('explore');
  });

  it('falls back to default for an external runner, which has no MangoStudio agent', () => {
    expect(resolveRunnerAgentId({ kind: 'external', targetId: 'codex' })).toBe('default');
  });
});
