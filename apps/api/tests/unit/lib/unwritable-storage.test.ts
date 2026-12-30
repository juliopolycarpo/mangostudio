import { describe, expect, it } from 'bun:test';

import { CliError } from '../../../src/cli/errors';
import {
  isSqliteNotWritable,
  storageRefusal,
  unwritableStorageMessage,
} from '../../../src/lib/unwritable-storage';

const storage = { homeDir: '/srv/u/.mango', databasePath: '/data/db/database.sqlite' };

function fault(code: string, path?: string): Error {
  return Object.assign(new Error(code), { code, path });
}

describe('unwritable storage', () => {
  it.each(['SQLITE_READONLY', 'SQLITE_READONLY_DIRECTORY', 'SQLITE_CANTOPEN'])(
    '%s names the database folder, also as the cause of another error',
    (code) => {
      expect(isSqliteNotWritable(fault(code))).toBe(true);
      for (const error of [fault(code), new Error('busy', { cause: fault(code) })]) {
        expect(unwritableStorageMessage(error, storage)).toContain('its database in /data/db.');
      }
    }
  );

  it.each(['EACCES', 'EPERM', 'EROFS'])('%s inside its folders names the path', (code) => {
    expect(unwritableStorageMessage(fault(code, '/srv/u/.mango/logs/a.log'), storage)).toBe(
      'MangoStudio could not write /srv/u/.mango/logs/a.log. Make /srv/u/.mango/logs writable by your user account, then start it again.'
    );
    expect(unwritableStorageMessage(fault(code, '/data/db/x'), storage)).toContain('/data/db/x');
  });

  // Regression: a name that starts with two dots read as the way out of the folder.
  it('owns a folder whose name starts with two dots', () => {
    expect(unwritableStorageMessage(fault('EACCES', '/srv/u/.mango/..old/b'), storage)).toContain(
      'could not write /srv/u/.mango/..old/b.'
    );
  });

  it.each([
    ['a path the hub does not own', fault('EACCES', '/usr/lib/thing')],
    ['a denial without a path', fault('EACCES')],
    ['another code', fault('ENOENT', '/srv/u/.mango/x')],
    ['a locked database', fault('SQLITE_BUSY')],
  ])('leaves %s as it is', (_case, error) => {
    expect(storageRefusal(error, storage.databasePath)).toBe(error);
  });

  it('turns an unwritable database into an operator error', () => {
    expect(storageRefusal(fault('SQLITE_READONLY'), storage.databasePath)).toBeInstanceOf(CliError);
  });
});
