import { describe, expect, it } from 'bun:test';

import {
  runtimeRemovalFor,
  type RuntimeUser,
} from '../../../../src/modules/environments/domain/runtime-removal';

function sshBox(id: string, config: Record<string, unknown>, userId = 'user-1'): RuntimeUser {
  return { id, userId, name: `Box ${id}`, transportKind: 'ssh', config };
}

const own = sshBox('a', { host: 'box.test', user: 'deploy', port: 22 });

describe('runtimeRemovalFor', () => {
  it.each([
    ['the same login', { host: 'box.test', user: 'deploy', port: 22 }],
    ['the host in another case', { host: 'BOX.test', user: 'deploy', port: 22 }],
    ['a login the SSH configuration completes', { host: 'box.test' }],
    ['another key', { host: 'box.test', user: 'deploy', identityFile: '/keys/b' }],
  ])('keeps the runtime for %s', (_what, config) => {
    expect(runtimeRemovalFor(own, [own, sshBox('b', config)])).toEqual({
      allowed: false,
      reason: 'shared',
      environments: ['Box b'],
      otherAccounts: false,
    });
  });

  it.each([
    ['another host', { host: 'other.test', user: 'deploy', port: 22 }],
    ['another user, whose home is another', { host: 'box.test', user: 'root', port: 22 }],
    ['another port', { host: 'box.test', user: 'deploy', port: 2222 }],
    ['a runtime path of its own', { host: 'box.test', remoteRuntimePath: '/opt/runtime' }],
    ['a configuration nobody can start', { host: '' }],
  ])('offers the removal next to %s', (_what, config) => {
    expect(runtimeRemovalFor(own, [own, sshBox('b', config)])).toEqual({ allowed: true });
  });

  it('counts other accounts without naming their machines', () => {
    const theirs = sshBox('a', { host: 'box.test' }, 'user-2');

    expect(runtimeRemovalFor(own, [own, theirs])).toEqual({
      allowed: false,
      reason: 'shared',
      environments: [],
      otherAccounts: true,
    });
  });

  it('has no answer for a machine the hub places no runtime on', () => {
    expect(
      runtimeRemovalFor({ ...own, transportKind: 'websocket', config: {} }, [])
    ).toBeUndefined();
  });
});
