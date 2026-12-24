import { describe, expect, it } from 'bun:test';

import { externalAgentDescriptor } from '../support/fixtures/external-agent-descriptor';
import { localEnvironment } from '../support/fixtures/local-environment';

describe('entity fixtures', () => {
  it('describes the connected local machine and lets a test override a field', () => {
    expect(localEnvironment()).toMatchObject({ id: 'local', status: { state: 'connected' } });
    expect(localEnvironment({ status: { state: 'disconnected' } })).toEqual({
      ...localEnvironment(),
      status: { state: 'disconnected' },
    });
  });

  it('describes a runnable Codex and lets a test override a field', () => {
    expect(externalAgentDescriptor()).toMatchObject({
      targetId: 'codex',
      installed: true,
      authState: 'signed-in',
    });
    expect(externalAgentDescriptor({ authState: 'signed-out' })).toEqual({
      ...externalAgentDescriptor(),
      authState: 'signed-out',
    });
  });
});
