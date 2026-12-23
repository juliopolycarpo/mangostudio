/**
 * Retries a prune `install.ps1 -Prune` could not finish last time.
 * `install-origin.json` carries `prunePending` forward across installs (see
 * `InstallOriginRecord`) for exactly one reason today: the script cannot delete
 * a version directory that is still the running exe, and records it to retry
 * once the process holding it has moved on. POSIX prunes never leave one behind
 * — the old binary is unlinked, not locked — so this only ever fires on
 * Windows. Called once, fire-and-forget, right after `serve` starts listening: a leftover
 * version directory is worth cleaning up, never worth delaying startup for,
 * so the caller never awaits this and every failure only logs.
 */

import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { createDiagnosticLogger } from '../../../lib/logger';
import { getRunDir } from '../../../lib/mango-paths';
import { currentInstallOriginProbe } from '../../machine/application/hub-service';
import { detectInstallOrigin, type InstallOriginProbe } from '../domain/install-origin';
import {
  buildScriptEnv,
  installerArgv,
  writeTempScriptReal,
} from '../infrastructure/installer-invocation';
import { type RunScript, runScript } from '../infrastructure/run-script';

const logger = createDiagnosticLogger('prune-retry');

export interface PruneRetryDeps {
  /** Checked before `probe()`, so a non-Windows start pays nothing for this hook. */
  readonly platform: NodeJS.Platform;
  readonly probe: () => InstallOriginProbe;
  readonly runScript: RunScript;
  readonly which: (name: string) => string | null;
  readonly writeScript: (directory: string) => Promise<string>;
  readonly mkdir: (directory: string) => Promise<void>;
  readonly removeDir: (directory: string) => Promise<void>;
  readonly runDir: () => string;
  readonly env: NodeJS.ProcessEnv;
  readonly pid: number;
}

function resolveDeps(deps: Partial<PruneRetryDeps>): PruneRetryDeps {
  return {
    platform: deps.platform ?? process.platform,
    probe: deps.probe ?? (() => currentInstallOriginProbe()),
    runScript: deps.runScript ?? runScript,
    which: deps.which ?? ((name) => Bun.which(name)),
    writeScript: deps.writeScript ?? ((directory) => writeTempScriptReal(directory, 'ps1')),
    mkdir: deps.mkdir ?? (async (directory) => void (await mkdir(directory, { recursive: true }))),
    removeDir:
      deps.removeDir ??
      (async (directory) => void (await rm(directory, { recursive: true, force: true }))),
    runDir: deps.runDir ?? getRunDir,
    env: deps.env ?? process.env,
    pid: deps.pid ?? process.pid,
  };
}

/**
 * // Usage: void runPruneRetry() — called from startServer() once listening.
 */
export async function runPruneRetry(deps: Partial<PruneRetryDeps> = {}): Promise<void> {
  const d = resolveDeps(deps);
  // Ahead of `probe()`: this runs on the startup tick of every hub, and the
  // probe is a realpath plus a read of `install-origin.json` that no non-
  // Windows start has any use for.
  if (d.platform !== 'win32') return;
  const installedVia = detectInstallOrigin(d.probe());
  const prunePending = installedVia.record?.prunePending;
  if (!prunePending?.length) return;

  const directory = join(d.runDir(), `.prune-retry-${d.pid}`);
  try {
    await d.mkdir(directory);
    const scriptPath = await d.writeScript(directory);
    const argv = installerArgv('ps1', scriptPath, ['-Prune'], d.which);
    const run = d.runScript(argv, { env: buildScriptEnv(d.env, installedVia) });
    for await (const line of run.lines) {
      logger.debug('output', { stream: line.stream, line: line.line });
    }
    const exitCode = await run.exitCode;
    if (exitCode === 0) {
      logger.info('retried', { pending: prunePending });
    } else {
      logger.warn('failed', { pending: prunePending, exitCode });
    }
  } catch (error) {
    logger.warn('failed', { pending: prunePending, error });
  } finally {
    // The `catch` above is inside the `try`, so a throw from here escapes the
    // function — and the only caller is `void runPruneRetry()` on the startup
    // tick, where that is an unhandled rejection. Cleaning up a scratch
    // directory is never worth taking the hub down for.
    await d.removeDir(directory).catch((error: unknown) => {
      logger.warn('cleanup_failed', { directory, error });
    });
  }
}
