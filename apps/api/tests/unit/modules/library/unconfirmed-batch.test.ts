import { describe, expect, it } from 'bun:test';

import { EnvironmentUnavailableError } from '../../../../src/lib/environment-unavailable';
import { unconfirmedBatchFailures } from '../../../../src/modules/library/application/unconfirmed-batch';

const OPERATIONS = [
  { resourceKey: 'skill:gh', locationId: 'claude-skills' },
  { resourceKey: 'skill:jq', locationId: 'codex-skills' },
];

describe('unconfirmedBatchFailures', () => {
  it('reports every operation as possibly made, without quoting the error', () => {
    const rows = unconfirmedBatchFailures(
      'ssh-box',
      OPERATIONS,
      'write-failed',
      new Error('socket /home/someone/.mango/run.sock closed')
    );

    expect(rows.map(({ message: _message, ...row }) => row)).toEqual([
      {
        resourceKey: 'skill:gh',
        environmentId: 'ssh-box',
        locationId: 'claude-skills',
        reason: 'write-failed',
      },
      {
        resourceKey: 'skill:jq',
        environmentId: 'ssh-box',
        locationId: 'codex-skills',
        reason: 'write-failed',
      },
    ]);
    for (const { message } of rows) {
      expect(message).toContain('may have been made');
      expect(message).not.toContain('/home/someone');
    }
  });

  it('gives the fixed connect-failure text when nothing was sent', () => {
    const [row] = unconfirmedBatchFailures(
      'ssh-box',
      OPERATIONS,
      'remove-failed',
      new EnvironmentUnavailableError('backing-off', 'ssh someone@host refused')
    );

    expect(row?.message).toBe(
      'The environment is unavailable; a new connection attempt is allowed shortly.'
    );
  });
});
