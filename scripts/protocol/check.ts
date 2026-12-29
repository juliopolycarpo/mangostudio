/**
 * The protocol-specific half of `bun run check`: the package's typecheck and
 * circular-import scan, the spec verifier, the TypeScript/Rust schema equality
 * check, the fixture generators' staleness checks, the manifest lockstep, and —
 * when a Rust toolchain is present — rustfmt, Clippy, `cargo doc` with warnings
 * denied, the cross-language round trip and, once those are done, Clippy again
 * over the full feature powerset.
 *
 * The workspace lint task runs with the protocol check. The repository root
 * owns Bun formatting; Dockerfiles are the only excluded file family.
 *
 * Flags: `--skip-format` (no rustfmt), `--ts-only`, `--rs-only`.
 *
 * @example
 * bun ./scripts/protocol/check.ts --ts-only
 */

import { parseScriptArgsOrExit } from '../lib/args';
import { ROOT_DIR } from '../lib/config';
import { exitWithResults, runCommand } from '../lib/runner';
import { runProtocolTasks } from './run-tasks';
import { protocolCheckTasks } from './tasks';

const args = process.argv.slice(2);
parseScriptArgsOrExit(
  { booleanFlags: ['--skip-format', '--ts-only', '--rs-only'] },
  'Usage: bun run protocol:check [--skip-format] [--ts-only | --rs-only]',
  args
);

exitWithResults(
  await runProtocolTasks(protocolCheckTasks(args), (task) =>
    runCommand(task.label, task.cmd, { cwd: ROOT_DIR, ...(task.env ? { env: task.env } : {}) })
  )
);
