/**
 * Runs a constant shell script on an SSH host via a fresh `ssh` spawn.
 *
 * Own invocation — never multiplexed onto the live protocol connection. Values
 * travel as argv (`$1`…) or stdin; the script itself is always a code-defined
 * constant. Leading-dash refusal for host/user/identity is already enforced by
 * {@link SshEnvironmentConfigSchema}.
 */

import { spawn } from 'node:child_process';

import {
  quoteForRemoteShell,
  SSH_FORCED_OPTIONS,
  sshDestination,
  type SshEnvironmentConfig,
} from '@mangostudio/shared/environments';
import { HIDDEN_WINDOW } from '@mangostudio/shared/process';

import type {
  RuntimeCommandOptions,
  RuntimeCommandResult,
  RuntimeCommandRunner,
} from '../domain/runtime-push';
import { type PipedChild, runPipedCommand } from './piped-command';

const DEFAULT_TIMEOUT_MS = 120_000;

export interface SshCommandRunnerDeps {
  /**
   * Starts `ssh` with the argv the runner built. Defaults to a plain `ssh`
   * spawn; a test that must trust a throwaway host key supplies its own.
   */
  readonly spawnSsh?: (args: readonly string[]) => PipedChild;
}

function spawnPlainSsh(args: readonly string[]): PipedChild {
  return spawn('ssh', [...args], { stdio: ['pipe', 'pipe', 'pipe'], ...HIDDEN_WINDOW });
}

/**
 * @example
 * const run = createSshCommandRunner({ host: 'build-01.internal' });
 * const { stdout } = await run('uname -m');
 */
export function createSshCommandRunner(
  config: SshEnvironmentConfig,
  deps: SshCommandRunnerDeps = {}
): RuntimeCommandRunner {
  const spawnSsh = deps.spawnSsh ?? spawnPlainSsh;
  return (script, options) => runOverSsh(config, spawnSsh, script, options);
}

/**
 * One remote command string for OpenSSH's login-shell join: `sh -c <script> sh
 * <args…>`, with every word quoted so spaces/metacharacters in a multi-statement
 * script stay one `-c` operand and positional `$1`… still arrive intact.
 */
export function buildSshRemoteCommand(script: string, args: readonly string[] = []): string {
  return ['sh', '-c', quoteForRemoteShell(script), 'sh', ...args.map(quoteForRemoteShell)].join(
    ' '
  );
}

function runOverSsh(
  config: SshEnvironmentConfig,
  spawnSsh: (args: readonly string[]) => PipedChild,
  script: string,
  options: RuntimeCommandOptions = {}
): Promise<RuntimeCommandResult> {
  const args = [
    ...SSH_FORCED_OPTIONS,
    ...(config.identityFile ? ['-o', 'IdentitiesOnly=yes', '-i', config.identityFile] : []),
    ...(config.port ? ['-p', String(config.port)] : []),
    '-T',
    '--',
    sshDestination(config),
    // OpenSSH joins argv after the destination into one remote command; pass a
    // single already-quoted string the way the launch argv does.
    buildSshRemoteCommand(script, options.args ?? []),
  ];

  return runPipedCommand(() => spawnSsh(args), {
    ...options,
    defaultTimeoutMs: DEFAULT_TIMEOUT_MS,
  });
}
