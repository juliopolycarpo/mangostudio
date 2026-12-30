import { describe, expect, it } from 'bun:test';

import {
  emptySshForm,
  isSshFormUsable,
  validateSshForm,
} from '../../../../src/features/environments/ssh-form';

describe('validateSshForm', () => {
  it('needs only a host', () => {
    expect(validateSshForm(emptySshForm())).toEqual(['host']);
    expect(isSshFormUsable({ ...emptySshForm(), host: 'build-01' })).toBe(true);
  });

  it('reports every refused field', () => {
    const errors = validateSshForm({
      host: '-oProxyCommand=id',
      user: '-l',
      port: '22abc',
      identityFile: ' -i',
      remoteRuntimePath: '-x',
    });
    expect([...errors].sort()).toEqual([
      'host',
      'identityFile',
      'port',
      'remoteRuntimePath',
      'user',
    ]);
  });

  for (const [port, usable] of [
    ['0', false],
    ['1', true],
    ['65535', true],
    ['65536', false],
    ['1e3', false],
  ] as const) {
    it(`${usable ? 'accepts' : 'refuses'} port ${port}`, () => {
      expect(isSshFormUsable({ ...emptySshForm(), host: 'build-01', port })).toBe(usable);
    });
  }
});
