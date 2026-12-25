import type { RuntimeClient } from '../../src/services/runtime-client/runtime-client';
import {
  RuntimeConnectionManager,
  setRuntimeConnectionManagerForTests,
} from '../../src/services/runtime-client/runtime-connection-manager';
import { createTargetPaths } from '../../src/services/runtime-client/target-paths';
import { POSIX_MANIFEST } from './fake-workspace-runtime';

/** One `git.exec` call, without the config overrides `runGit` puts in front. */
interface RecordedGitCall {
  readonly args: readonly string[];
  readonly timeoutMs: number | undefined;
  readonly signal: AbortSignal | undefined;
}

export interface FakeRecordingGitRuntime {
  readonly calls: readonly RecordedGitCall[];
  restore(): void;
}

/**
 * Installs a runtime whose `git.exec` records each call and succeeds. `answers`
 * maps a subcommand (`args[0]`, after the config overrides) to its stdout, or to
 * a function of the arguments that returns it; any other subcommand prints nothing.
 *
 * @example
 * const runtime = installFakeRecordingGitRuntime({ 'rev-parse': '/repo\n' });
 * // ... exercise the code ...
 * runtime.restore();
 */
export function installFakeRecordingGitRuntime(
  answers: Readonly<Record<string, string | ((args: readonly string[]) => string)>>
): FakeRecordingGitRuntime {
  const calls: RecordedGitCall[] = [];
  const client = {
    manifest: POSIX_MANIFEST,
    paths: createTargetPaths(POSIX_MANIFEST),
    git: {
      exec: (
        params: { args: readonly string[]; timeoutMs?: number },
        options?: { signal?: AbortSignal }
      ) => {
        // `runGit` prepends `-c log.showSignature=false`.
        const args = params.args.slice(2);
        calls.push({ args, timeoutMs: params.timeoutMs, signal: options?.signal });
        const answer = answers[args[0]] ?? '';
        const stdout = typeof answer === 'string' ? answer : answer(args);
        return Promise.resolve({ stdout, stderr: '', exitCode: 0 });
      },
    },
  } as unknown as RuntimeClient;
  setRuntimeConnectionManagerForTests(
    new RuntimeConnectionManager({
      resolveEnvironment: (userId, environmentId) =>
        Promise.resolve({
          id: environmentId,
          userId,
          name: 'Recording',
          transportKind: 'stdio',
          config: {},
          enabled: true,
        }),
      connectors: { stdio: () => Promise.resolve({ client, close: () => undefined }) },
    })
  );
  return { calls, restore: () => setRuntimeConnectionManagerForTests(undefined) };
}
