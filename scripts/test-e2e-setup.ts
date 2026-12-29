import { parseScriptArgsOrExit } from './lib/args';
import { BROWSER_SMOKE_SETUP_COMMAND } from './lib/browser-smoke';
import { ROOT_DIR } from './lib/config';
import { exitWithResults, header, runCommand } from './lib/runner';

parseScriptArgsOrExit(
  {},
  `Usage: bun run test:e2e:setup

Installs Playwright Chromium and, on Linux, its system packages (may ask for the sudo password).`
);

header('Browser Smoke Setup');

const result = await runCommand('playwright:chromium', [...BROWSER_SMOKE_SETUP_COMMAND], {
  cwd: ROOT_DIR,
  // `--with-deps` runs sudo, which needs the terminal to ask for the password.
  stdin: 'inherit',
});

exitWithResults([result]);
