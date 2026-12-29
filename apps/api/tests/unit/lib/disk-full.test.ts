import { Database } from 'bun:sqlite';
import { describe, expect, it } from 'bun:test';

import { isDiskFull } from '../../../src/lib/disk-full';

function fullDatabaseError(): unknown {
  const sqlite = new Database(':memory:');
  try {
    sqlite.exec('CREATE TABLE t (x); PRAGMA max_page_count = 2;');
    sqlite.run('INSERT INTO t VALUES (zeroblob(100000))');
  } catch (error) {
    return error;
  } finally {
    sqlite.close();
  }
  throw new Error('expected the insert past max_page_count to fail');
}

const systemError = (code: string, errno?: number) =>
  Object.assign(new Error(code), { code, ...(errno === undefined ? {} : { errno }) });

describe('isDiskFull', () => {
  it('recognises the errors of a full database and of a full filesystem', () => {
    expect(isDiskFull(fullDatabaseError())).toBe(true);
    expect(isDiskFull(systemError('ENOSPC', -28))).toBe(true);
    expect(isDiskFull(systemError('EDQUOT', -122))).toBe(true);
  });

  it.each([
    ['another system error', systemError('EACCES', -13)],
    ['the same name without an errno, as an environment reports it', systemError('ENOSPC')],
    ['a value that is not an error', 'ENOSPC'],
  ])('does not take %s for it', (_name, error) => {
    expect(isDiskFull(error)).toBe(false);
  });
});
