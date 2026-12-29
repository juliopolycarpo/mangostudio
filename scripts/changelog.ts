import { type CliffResult, parseChangelogArgs, runChangelog } from './lib/changelog';
import { ROOT_DIR } from './lib/config';
import { rootReleaseVersion } from './lib/release-version';
import { fatal } from './lib/runner';

function printHelp(): never {
  console.log(`Usage: bun run changelog <mode>

Project wrapper around git-cliff (see cliff.toml). Modes:
  --init [version]       Regenerate CHANGELOG.md from full history (default tag:
                         the root package.json version)
  --preview [--base ref] [--head ref]
                         Print a branch's changelog entries (defaults:
                         base origin/main, head HEAD)
  --release <version>    Regenerate CHANGELOG.md including <version>
  --help                 Show this help message`);
  process.exit(0);
}

// Real git-cliff invocation. Captures stdout (preview prints it) and streams
// git-cliff's own diagnostics to stderr. A run ended by a signal has no exit code.
const runCliff = (args: readonly string[]): CliffResult => {
  const proc = Bun.spawnSync(['bunx', 'git-cliff', ...args], { cwd: ROOT_DIR });
  process.stderr.write(proc.stderr.toString());
  return { stdout: proc.stdout.toString(), exitCode: proc.exitCode ?? 1 };
};

// Resolve the `--init` baseline up front; surface a malformed root version as a
// clean fatal, matching build.ts and pack-npm.ts rather than an uncaught throw.
let initialVersion: string;
try {
  initialVersion = rootReleaseVersion();
} catch (caught) {
  fatal(caught instanceof Error ? caught.message : String(caught));
}

const mode = parseChangelogArgs(process.argv.slice(2), initialVersion);
if (!mode) {
  printHelp();
}

const { output, exitCode } = runChangelog(mode, runCliff);
if (mode.kind === 'preview') {
  process.stdout.write(output);
}
process.exit(exitCode);
