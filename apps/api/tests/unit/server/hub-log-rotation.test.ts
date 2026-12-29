import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { closeSync, openSync, readFileSync, writeFileSync, writeSync } from 'node:fs';
import { mkdir, mkdtemp, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { followFile } from '../../../src/cli/log-tail';
import { pruneServerLogs, rotateLogFile } from '../../../src/server/hub-log-rotation';
import { removeFixtureDir } from '../../support/remove-fixture-dir';

let folder = '';
let log = '';

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'mango-log-rotation-'));
  log = join(folder, 'service.log');
});

afterEach(async () => {
  await removeFixtureDir({ role: 'hub-log-rotation', path: folder });
});

describe('rotateLogFile', () => {
  it('moves a log over the limit aside and lets its writer go on from the start', async () => {
    const writer = openSync(log, 'a');
    try {
      writeSync(writer, 'older lines\n');

      expect(rotateLogFile(log, 4)).toBe(true);
      writeSync(writer, 'newer\n');

      expect(await Bun.file(`${log}.1`).text()).toBe('older lines\n');
      expect(await Bun.file(log).text()).toBe('newer\n');
    } finally {
      closeSync(writer);
    }
  });

  it('leaves a small or missing log alone', () => {
    expect(rotateLogFile(log, 4)).toBe(false);
    writeFileSync(log, 'ab');
    expect(rotateLogFile(log, 4)).toBe(false);
    expect(readFileSync(log, 'utf8')).toBe('ab');
  });

  // A Windows task's `Out-File` refuses a second writer; a read-only file does the same here.
  it('leaves a small log it may not write alone, without an error', () => {
    writeFileSync(log, 'ab', { mode: 0o444 });

    expect(rotateLogFile(log, 4)).toBe(false);
  });

  it('is followed by `logs -f` from its new start', async () => {
    writeFileSync(log, 'first line\n');
    const printed: string[] = [];
    const stop = Promise.withResolvers<void>();
    let pass = 0;

    await followFile(log, 0, (chunk) => printed.push(chunk), {
      size: (path) => Promise.resolve(Bun.file(path).size),
      readFrom: (path, offset, end) => Bun.file(path).slice(offset, end).text(),
      stopped: stop.promise,
      sleep: () => {
        pass += 1;
        if (pass === 1) {
          rotateLogFile(log, 4);
          writeFileSync(log, 'next\n', { flag: 'a' });
        } else stop.resolve();
        return Promise.resolve();
      },
    });

    expect(printed.join('')).toBe('first line\nnext\n');
  });
});

describe('pruneServerLogs', () => {
  it('keeps the newest five starts, the current one among them, and other files', async () => {
    const starts = [1, 2, 3, 4, 5, 6, 7].map((day) => `server-2026010${day}-000000.log`);
    for (const name of [...starts, `${starts[0]}.1`, 'service.log', 'server-notes.log']) {
      writeFileSync(join(folder, name), 'x');
    }

    // The current log is the oldest by name, as after a clock set back.
    await pruneServerLogs(folder, join(folder, starts[0] ?? ''));

    expect((await readdir(folder)).sort()).toEqual(
      [
        starts[0],
        `${starts[0]}.1`,
        ...starts.slice(3),
        'server-notes.log',
        'service.log',
      ].sort() as string[]
    );
  });

  it('goes on past a log it cannot delete', async () => {
    // A folder of that name refuses a plain delete, as a file open on Windows does.
    const stuck = 'server-20260102-000000.log';
    await mkdir(join(folder, stuck));
    const starts = [1, 3, 4, 5, 6, 7].map((day) => `server-2026010${day}-000000.log`);
    for (const name of starts) writeFileSync(join(folder, name), 'x');

    await pruneServerLogs(folder, join(folder, 'server-20260108-000000.log'));

    expect((await readdir(folder)).sort()).toEqual([stuck, ...starts.slice(2)]);
  });
});
