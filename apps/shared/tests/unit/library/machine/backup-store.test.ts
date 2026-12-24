import { describe, expect, it } from 'bun:test';

import { assertBackupId } from '../../../../src/library/machine';

describe('assertBackupId', () => {
  it('accepts the id shape the runtime writes', () => {
    expect(() => assertBackupId('2026-07-27T10-00-00.000Z-0123456789abcdef')).not.toThrow();
  });

  it.each(['', '.', '..', '../escape', 'set/child', 'set\\child', '.hidden'])(
    'refuses %j, which is not one plain path segment',
    (backupId) => {
      expect(() => assertBackupId(backupId)).toThrow(
        new TypeError(`Invalid library backup id: "${backupId}".`)
      );
    }
  );
});
