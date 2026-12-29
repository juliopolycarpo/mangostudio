import { expect, test } from 'bun:test';

import { useScratchDirs } from './support/scratch-dirs';
import { runScriptCopy } from './support/script-copy';

const makeScratchDir = useScratchDirs();

// The fake is a shell script, which Windows cannot start.
test.skipIf(process.platform === 'win32')(
  'test:e2e:setup hands the Playwright installer its stdin, so sudo can ask for a password',
  () => {
    const { exitCode, calls, output } = runScriptCopy(
      makeScratchDir('e2e-setup-'),
      'test-e2e-setup.ts',
      [],
      'from-the-terminal\n'
    );

    expect(exitCode, output).toBe(0);
    expect(calls).toBe('bunx playwright install --with-deps chromium stdin=from-the-terminal\n');
  }
);
