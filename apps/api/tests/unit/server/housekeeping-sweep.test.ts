import { afterEach, describe, expect, it } from 'bun:test';
import { readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { startHousekeepingSweep } from '../../../src/server/housekeeping-sweep';
import { removeFixtureDir } from '../../support/remove-fixture-dir';

const folders: string[] = [];

afterEach(async () => {
  for (const path of folders.splice(0)) {
    await removeFixtureDir({ role: 'housekeeping-sweep', path });
  }
});

describe('startHousekeepingSweep', () => {
  it('rotates the hub log on each pass', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'mango-housekeeping-'));
    folders.push(folder);
    const log = join(folder, 'service.log');
    writeFileSync(log, 'a long enough log\n');
    const sweep = startHousekeepingSweep(log, 4);

    await sweep.run();
    await sweep.stop();

    expect(readFileSync(`${log}.1`, 'utf8')).toBe('a long enough log\n');
    expect(readFileSync(log, 'utf8')).toBe('');
  });
});
