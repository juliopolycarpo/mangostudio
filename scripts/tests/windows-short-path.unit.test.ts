import { describe, expect, test } from 'bun:test';
import { mkdirSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { windowsShortPath } from '../lib/windows-short-path';
import { useScratchDirs } from './support/scratch-dirs';

const onWindows = process.platform === 'win32';

describe('windowsShortPath', () => {
  const scratch = useScratchDirs();

  test.skipIf(!onWindows)('names the same directory without a space or a long name', () => {
    const home = join(scratch('short-path-'), 'Ana Maria', '.cargo');
    mkdirSync(home, { recursive: true });

    const short = windowsShortPath(home);

    expect(realpathSync.native(short)).toBe(realpathSync.native(home));
    // A volume can be set to keep no short names; the long spelling is then the only one.
    if (short !== home) expect(short).not.toContain(' ');
  });

  test('returns a path that does not exist, or any path off Windows, as given', () => {
    const missing = join(tmpdir(), 'no such directory', '.cargo');
    expect(windowsShortPath(missing)).toBe(missing);
    if (!onWindows) expect(windowsShortPath(tmpdir())).toBe(tmpdir());
  });
});
