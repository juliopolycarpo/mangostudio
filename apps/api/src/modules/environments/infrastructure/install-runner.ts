/**
 * Runs an install recipe on the environment it was approved for.
 *
 * Execution moved to the runtime, so what is left here is the relay: the hub
 * asks a machine to run an argv it built, and turns the machine's `evt` frames
 * back into the log callbacks the install service has always consumed. The SSE
 * stream a browser sees is unchanged in shape — only the host that produced the
 * bytes moved.
 *
 * Cancellation crosses the boundary as a method call rather than a signal,
 * because the child belongs to the other side; a runtime that has gone away
 * cannot be told, which the connection failure already reports.
 */

import { ORDERED_ANSWER_MINOR } from '@mangostudio/protocol';
import type { InstallRunStatus, ToolchainSelection } from '@mangostudio/shared/environments';
import { LOCAL_ENVIRONMENT_ID } from '@mangostudio/shared/environments';
import {
  RUNTIME_INSTALL_OUTPUT_TOPIC,
  type RuntimeInstallOutputEvent,
  type RuntimeInstallScript,
} from '@mangostudio/shared/runtime-contract';

import {
  environmentUnavailableText,
  isEnvironmentUnavailable,
} from '../../../lib/environment-unavailable';
import { createDiagnosticLogger } from '../../../lib/logger';
import { getInstallLogPath } from '../../../lib/mango-paths';
import type { RuntimeClient } from '../../../services/runtime-client/runtime-client';
import { getRuntimeClient } from '../../../services/runtime-client/runtime-connection-manager';
import { toolchainParams } from '../application/toolchain-service';

const logger = createDiagnosticLogger('install-runner');

// Re-exported so the relay's tests name the protocol's own feature minor.
export { ORDERED_ANSWER_MINOR };

type InstallOutputStream = RuntimeInstallOutputEvent['stream'];

/**
 * How long the relay keeps listening past the answer of a peer below
 * {@link ORDERED_ANSWER_MINOR}. The lines the answer overtook were already
 * written by then, so they trail it by one transport hop, not by more work.
 */
export const UNORDERED_OUTPUT_GRACE_MS = 250;

/**
 * How long past the recipe's own timeout the hub waits for a run to answer. The runtime kills the
 * child on time, but its clock starts only when a process slot is free, up to 60 s after the
 * request (`SHELL_QUEUE_WAIT`), and it cleans up afterwards. Anything later is a link that
 * stopped answering: giving up sooner would call a live install failed and invite a second one.
 */
export const INSTALL_ANSWER_SLACK_MS = 90_000;

export interface InstallLogLine {
  readonly stream: InstallOutputStream;
  readonly line: string;
}

interface RunInstallCommand {
  readonly runId: string;
  readonly userId: string;
  readonly environmentId: string;
  readonly argv: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
  /** Exit codes besides 0 that still count as `succeeded` (winget's "already current"). */
  readonly acceptedExitCodes?: readonly number[];
  /** Absent: the runtime's own PATH. The service resolves this per environment. */
  readonly toolchain?: ToolchainSelection;
  /** Set for a recipe that runs a downloaded script. */
  readonly download?: {
    /** The runtime writes it to its own disk and adds its path to `argv`. */
    readonly script: RuntimeInstallScript;
    /** What the user can run by hand when the runtime cannot receive `script`. */
    readonly copyCommand: string;
  };
}

interface RunInstallOptions {
  readonly signal?: AbortSignal;
  readonly onLog?: (event: InstallLogLine) => void;
}

interface InstallRunnerResult {
  readonly exitCode: number | null;
  readonly status: Exclude<InstallRunStatus, 'running'>;
  readonly truncated: boolean;
  readonly finishedAt: number;
  readonly durationMs: number;
}

export interface InstallRunner {
  run(command: RunInstallCommand, options?: RunInstallOptions): Promise<InstallRunnerResult>;
}

export interface InstallRunnerDeps {
  readonly resolveClient: (userId: string, environmentId: string) => Promise<RuntimeClient>;
  /**
   * Where the run's log lives on the machine that produces it. The hub's own
   * layout is used for its own machine; a remote runtime is told a path under
   * its own home rather than one that only exists here.
   */
  readonly logPathFor: (runId: string, environmentId: string) => string;
  readonly now: () => number;
  /** Listening past the answer on a peer below {@link ORDERED_ANSWER_MINOR}. */
  readonly unorderedOutputGraceMs: number;
}

/**
 * A remote runtime writes its log beside its own runtime home. The hub keeps
 * the authoritative copy in the stream it relays and in the audit row, so this
 * path only has to be writable there, not meaningful here.
 */
function defaultLogPath(runId: string, environmentId: string): string {
  return environmentId === LOCAL_ENVIRONMENT_ID
    ? getInstallLogPath(runId)
    : `.mango/runtime/logs/install-${runId}.log`;
}

const defaultDeps: InstallRunnerDeps = {
  resolveClient: (userId, environmentId) => getRuntimeClient(userId, environmentId),
  logPathFor: defaultLogPath,
  now: Date.now,
  unorderedOutputGraceMs: UNORDERED_OUTPUT_GRACE_MS,
};

/**
 * Why a runtime from before `manifest.installScript` gets no downloaded script,
 * and what to do instead.
 * // Usage: outdatedRuntimeText('curl -fsSL https://bun.com/install | bash')
 */
export function outdatedRuntimeText(copyCommand: string): string {
  return `This environment's runtime is from an older release and cannot receive installer scripts. Update the runtime, or run this command there yourself: ${copyCommand}`;
}

/**
 * Resolves after `ms` when the peer negotiated a minor below
 * {@link ORDERED_ANSWER_MINOR}, at once otherwise: the window in which output
 * the answer overtook can still arrive.
 *
 * @example
 * await awaitUnorderedOutput(client.effectiveMinor, 250);
 */
function awaitUnorderedOutput(effectiveMinor: number, ms: number): Promise<void> {
  if (effectiveMinor >= ORDERED_ANSWER_MINOR || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function createInstallRunner(overrides: Partial<InstallRunnerDeps> = {}): InstallRunner {
  const deps = { ...defaultDeps, ...overrides };

  return {
    async run(command, options = {}) {
      const startedAt = deps.now();
      const failure = (status: Exclude<InstallRunStatus, 'running'>): InstallRunnerResult => {
        const finishedAt = deps.now();
        return {
          exitCode: null,
          status,
          truncated: false,
          finishedAt,
          durationMs: finishedAt - startedAt,
        };
      };

      if (options.signal?.aborted) return failure('cancelled');

      let client: RuntimeClient;
      try {
        client = await deps.resolveClient(command.userId, command.environmentId);
      } catch (error) {
        // A connect refusal already has fixed per-reason copy; anything else is
        // the hub's own error, kept in the log rather than on the run's stream.
        logger.warn('resolve_client_failed', {
          runId: command.runId,
          environmentId: command.environmentId,
          error,
        });
        options.onLog?.({
          stream: 'system',
          line: isEnvironmentUnavailable(error)
            ? environmentUnavailableText(error)
            : 'The environment could not be reached. Details are in the hub log.',
        });
        return failure('spawn-failed');
      }

      // The preview refuses this earlier when it can. Only this client is certain
      // to be the one that runs the install, and an older runtime would ignore the
      // script, start the bare interpreter and report success.
      if (command.download && client.manifest.installScript !== true) {
        options.onLog?.({
          stream: 'system',
          line: outdatedRuntimeText(command.download.copyCommand),
        });
        return failure('spawn-failed');
      }

      // Subscribed before the request goes out: a fast installer can produce
      // output before `run` resolves, and a listener attached afterwards would
      // miss exactly the first lines someone is watching for.
      const unsubscribe = client.onEvent((event) => {
        if (event.topic !== RUNTIME_INSTALL_OUTPUT_TOPIC) return;
        if (event.streamId !== command.runId) return;
        const payload = event.payload as RuntimeInstallOutputEvent;
        if (payload.end) return;
        options.onLog?.({ stream: payload.stream, line: payload.line });
      });

      const cancel = () => {
        // The child belongs to the other side, so cancellation is a request
        // rather than a signal; a runtime that is already gone cannot be told,
        // and the run's own failure reports that.
        void client.install.cancel({ runId: command.runId }).catch(() => undefined);
      };
      options.signal?.addEventListener('abort', cancel, { once: true });
      if (options.signal?.aborted) cancel();

      try {
        const result = await client.install.run(
          {
            runId: command.runId,
            argv: [...command.argv],
            ...(command.env && { env: command.env }),
            timeoutMs: command.timeoutMs,
            logPath: deps.logPathFor(command.runId, command.environmentId),
            ...toolchainParams(client.manifest, command.toolchain),
            ...(command.acceptedExitCodes && { acceptedExitCodes: command.acceptedExitCodes }),
            ...(command.download && { script: command.download.script }),
          },
          { timeoutMs: command.timeoutMs + INSTALL_ANSWER_SLACK_MS }
        );
        return {
          exitCode: result.exitCode,
          status: result.status,
          truncated: result.truncated,
          // Audit rows are hub-local; stamp completion with the hub clock and
          // keep the remote-measured duration as the wall time the installer
          // actually spent on that machine.
          finishedAt: deps.now(),
          durationMs: result.durationMs,
        };
      } catch (error) {
        logger.warn('install_relay_failed', {
          runId: command.runId,
          environmentId: command.environmentId,
          error,
        });
        options.onLog?.({
          stream: 'system',
          line: 'Install execution failed. Details are in the hub log.',
        });
        // The installer may well have started; reporting `spawn-failed` would
        // claim otherwise. `failed` is the honest reading of "we lost track".
        return failure('failed');
      } finally {
        options.signal?.removeEventListener('abort', cancel);
        await awaitUnorderedOutput(client.effectiveMinor, deps.unorderedOutputGraceMs);
        unsubscribe();
      }
    },
  };
}

export const installRunner = createInstallRunner();
