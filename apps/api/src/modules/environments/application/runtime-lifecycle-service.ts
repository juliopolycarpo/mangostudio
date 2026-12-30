import { access, readFile } from 'node:fs/promises';
/**
 * Runtime install/upgrade/reinstall runs with an SSE log stream.
 *
 * Uses the same {@link RunEventStream} as {@link install-service} so the
 * frontend can reuse the install console parser. One active run per
 * environment; progress bytes from {@link pushRuntimeBinary} land as log lines.
 */
import { join } from 'node:path';

import { isReservedErrorCode, RemoteError, RESERVED_ERROR_CODES } from '@mangostudio/protocol';
import type {
  EnvironmentTransportKind,
  InstallStreamEvent,
  RuntimeLifecycleInstallBody,
  RuntimeLifecycleStartResponse,
  RuntimeLifecycleView,
  RuntimePairedBootstrapBody,
  RuntimeSetupBody,
  RuntimeStagedAsset,
  SshEnvironmentConfig,
} from '@mangostudio/shared/environments';
import {
  DEFAULT_SSH_RUNTIME_PATH,
  LOCAL_ENVIRONMENT_ID,
  sshRuntimePath,
} from '@mangostudio/shared/environments';
import { directoryHashDomainOf } from '@mangostudio/shared/library';
import {
  RUNTIME_UPDATE_REFUSED,
  RuntimeConsentDeniedError,
  RuntimePolicyDeniedError,
} from '@mangostudio/shared/runtime-contract';
import {
  parsePlatformProbe,
  PLATFORM_PROBE_SCRIPT,
  resolveRuntimePlatformId,
  RUNTIME_CAPABILITY_KEYS,
  RUNTIME_CONSENT_PRESETS,
  type RuntimeCapabilityAllow,
  type RuntimeHealthReport,
} from '@mangostudio/shared/runtime-home';

import { getConfig, getHomeMangoDir, getVersion, isDevelopmentVersion } from '../../../lib/config';
import {
  environmentUnavailableText,
  isEnvironmentUnavailable,
} from '../../../lib/environment-unavailable';
import { createDiagnosticLogger } from '../../../lib/logger';
import {
  getRuntimeConnectionManager,
  type RuntimeConnectionManager,
} from '../../../services/runtime-client/runtime-connection-manager';
import { generateId } from '../../../utils/id';
import { environmentConfigFor } from '../domain/environment-config';
import { EnvironmentServiceError } from '../domain/environment-error';
import { runtimeDialEndpoint } from '../domain/pairing-token';
import {
  buildConnectBootstrapCommand,
  buildServiceInstallCommand,
  RESOLVE_RUNTIME_PATH,
} from '../domain/remote-bootstrap-commands';
import {
  classifyRemoteFailure,
  type RemoteFailureReason,
  RemoteStepError,
} from '../domain/remote-failure';
import {
  buildRuntimeLifecycleView,
  canUpdateOverLiveConnection,
  stagedRuntimeAsset,
} from '../domain/runtime-lifecycle-view';
import { streamRuntimeUpdate } from '../domain/runtime-live-update';
import {
  describeResult,
  pushRuntimeBinary,
  remoteOutputOf,
  type RuntimeCommandResult,
  type RuntimeCommandRunner,
  RuntimePushError,
  runtimeSlotBytesScript,
  runtimeVersionScript,
} from '../domain/runtime-push';
import {
  type LoadedRuntimeAsset,
  loadRuntimeReleaseBytes,
  pinnedRuntimeDigest,
  RUNTIME_CACHE_DIR_NAME,
  RuntimeAssetLoadError,
  runtimeDigestSidecarPath,
} from '../domain/runtime-release-fetch';
import { runtimeRemovalFor } from '../domain/runtime-removal';
import { classifySshFailure, describeSshFailure } from '../domain/ssh-failure';
import { localRuntimeBuildCommand, localRuntimeBuildPath } from '../domain/wsl-runtime-release';
import {
  type EnvironmentRecord,
  environmentRepository,
} from '../infrastructure/environment-repository';
import { createSshCommandRunner } from '../infrastructure/ssh-command-runner';
import {
  WslDevBuildError,
  type WslProvisioner,
  wslProvisioner,
  WslProvisioningError,
} from '../infrastructure/wsl-provisioner';
import {
  createRecentRunStreams,
  createRunEventStream,
  type RunEventStream,
  type RunLog,
} from './run-event-stream';
import { type RuntimePairingService, runtimePairingService } from './runtime-pairing-service';
import { describeRuntimeWork, readRuntimeWork, type RuntimeWork } from './runtime-work';

const logger = createDiagnosticLogger('runtime-lifecycle');

/**
 * Why a run failed, in the classes a client can tell apart. Logged as `reason`
 * beside the raw error; the stream carries only the fixed copy for it.
 */
export type RunFailureReason =
  | RemoteFailureReason
  /** A connect refusal; its own per-reason copy names the cause. */
  | 'environment-unavailable'
  | 'runtime-push-failed'
  | 'wsl-provisioning-failed'
  /** A source checkout has no Linux runtime of the right version for the distribution. */
  | 'wsl-dev-build-required'
  /** The hub could not reach the release host. */
  | 'release-unreachable'
  /** The release answered, or its bytes could not be read or verified. */
  | 'release-unavailable'
  /** The connected runtime answered with an error. */
  | 'runtime-error'
  | 'run-failed';

/**
 * The stderr line a failed run publishes. Every class below is the hub's own
 * (or the connected machine's) error text, which embeds filesystem paths, remote
 * stderr or driver wording, so the stream gets fixed copy and the hub log gets
 * the error with the run and environment id. Only a lifecycle refusal, whose
 * text this module writes as a fixed sentence, passes through. The runtime's
 * `RemoteError` text is not trusted either: the hub builds the same class for
 * its own connect and transport failures.
 *
 * @example
 * failureLineFor(new RuntimePushError('Could not probe "h": /home/a/.ssh: denied'), 'r', 'e');
 * // 'The runtime could not be copied to the machine. Check the machine, then try again. Details are in the hub log.'
 */
export function failureLineFor(error: unknown, runId: string, environmentId: string): string {
  if (error instanceof RuntimeLifecycleUnavailableError) return error.message;
  const { reason, line } = describeRunFailure(error);
  logger.warn('run_failed', {
    runId,
    environmentId,
    reason,
    // The logger keeps an error's name and message; the peer's code is neither.
    ...(error instanceof RemoteError && { code: error.code }),
    // A classified step message describes the cause without quoting the command,
    // so the log gets the output itself.
    ...(error instanceof RemoteStepError && {
      exitCode: error.remote.exitCode,
      output: error.remote.output,
    }),
    error,
  });
  return line;
}

function describeRunFailure(error: unknown): { reason: RunFailureReason; line: string } {
  // Checked before RemoteError, which it extends.
  if (isEnvironmentUnavailable(error)) {
    return { reason: 'environment-unavailable', line: environmentUnavailableText(error) };
  }
  if (error instanceof RuntimePushError) {
    // A failed command's own output is classified the way an SSH removal is;
    // an error without one (a probe the hub could not parse) gets the push copy.
    if (error.remote) {
      const { reason, message } = classifyRemoteFailure(error.remote);
      return { reason, line: message };
    }
    return {
      reason: 'runtime-push-failed',
      line: 'The runtime could not be copied to the machine. Check the machine, then try again. Details are in the hub log.',
    };
  }
  if (error instanceof RemoteStepError) {
    // The step name is the hub's own; the cause is classified from the output.
    const { reason, message } = classifyRemoteFailure(error.remote);
    return { reason, line: `${error.step} failed. ${message}` };
  }
  // Before WslProvisioningError, which it extends.
  if (error instanceof WslDevBuildError) {
    // The build command is a fixed script with the platform id, which the hub
    // detected from a closed set. `--out` is relative to the repository root,
    // where the command runs, so the hub's own directory never appears.
    const command = localRuntimeBuildCommand(
      error.platformId,
      localRuntimeBuildPath('.', error.platformId)
    );
    return {
      reason: 'wsl-dev-build-required',
      line: `This MangoStudio runs from a source checkout and needs its own Linux runtime in the WSL distribution. From the repository root run \`${command}\`, then connect again. Details are in the hub log.`,
    };
  }
  if (error instanceof WslProvisioningError) {
    return {
      reason: 'wsl-provisioning-failed',
      line: 'The runtime could not be set up in the WSL distribution. Check that the distribution starts, then try again. Details are in the hub log.',
    };
  }
  if (error instanceof RuntimeAssetLoadError) {
    return error.unreachable
      ? {
          reason: 'release-unreachable',
          line: "The hub could not reach the release host to download the runtime. Check the hub's network, then try again. Details are in the hub log.",
        }
      : {
          reason: 'release-unavailable',
          line: 'The runtime for this release could not be loaded or verified. Details are in the hub log.',
        };
  }
  if (error instanceof RemoteError) {
    // Only a code this repo defines is shown: it is a stable constant, where an
    // unknown code is text the other end chose.
    const known = isReservedErrorCode(error.code) || error.code === RUNTIME_UPDATE_REFUSED;
    return {
      reason: 'runtime-error',
      line: `The runtime reported an error${known ? ` (${error.code})` : ''}. Details are in the hub log.`,
    };
  }
  return { reason: 'run-failed', line: 'The runtime action failed. Details are in the hub log.' };
}

/**
 * What a streamed run is doing, which is not the same question as whether one
 * is running.
 *
 * One run per environment owns the log stream, whatever its kind — that is what
 * the conflict checks read the map for. Only an `install` also means "this
 * environment is mid-mutation, do not touch it": a `download` writes to the
 * hub's own version-keyed cache and nothing else, so blocking an edit or a
 * delete on it told the user an install was in progress when the whole point of
 * the action was that nothing was being installed.
 */
type ActiveRunKind = 'install' | 'download';

interface ActiveRun {
  readonly kind: ActiveRunKind;
  readonly runId: string;
  readonly userId: string;
  readonly environmentId: string;
  readonly startedAt: number;
  readonly stream: RunEventStream;
  readonly abort: AbortController;
}

export class RuntimeLifecycleUnavailableError extends Error {
  constructor(
    message: string,
    readonly status: 404 | 409 | 400 = 404
  ) {
    super(message);
    this.name = 'RuntimeLifecycleUnavailableError';
  }
}

interface RuntimeLifecycleViewOptions {
  /**
   * Reads the slot's byte size for the removal dialog's byte count. Off by
   * default: a WSL read boots a stopped distribution, which is fine for a
   * deliberate "how much would removing this free" click but not for the
   * panel's 15s poll (`docs`: `readSlotBytes`).
   */
  readonly includeSlotBytes?: boolean;
}

export interface RuntimeLifecycleService {
  getView(
    userId: string,
    environmentId: string,
    options?: RuntimeLifecycleViewOptions
  ): Promise<RuntimeLifecycleView>;
  startInstall(
    userId: string,
    environmentId: string,
    body: RuntimeLifecycleInstallBody
  ): Promise<RuntimeLifecycleStartResponse>;
  startSetup(
    userId: string,
    environmentId: string,
    body: RuntimeSetupBody
  ): Promise<RuntimeLifecycleView>;
  /**
   * Provisions an ssh-reachable machine so it dials this hub over WebSocket:
   * push, consent, credential, service. See {@link runPairedBootstrap}.
   */
  startPairedBootstrap(
    userId: string,
    environmentId: string,
    body: RuntimePairedBootstrapBody
  ): Promise<RuntimeLifecycleStartResponse>;
  getRunStream(runId: string, userId: string): Promise<AsyncIterable<InstallStreamEvent> | null>;
  cancel(runId: string, userId: string): Promise<boolean>;
  /**
   * Whether something is writing to this environment's machine right now, which
   * is what makes editing or deleting it unsafe. A staged download is not that:
   * see {@link ActiveRunKind}.
   */
  hasActiveInstall(userId: string, environmentId: string): boolean;
  /**
   * Stops whatever run this environment has, by environment rather than by run
   * id. For the caller that is removing the environment itself and has no run
   * id to hand — see {@link EnvironmentService.remove}.
   */
  cancelForEnvironment(userId: string, environmentId: string): boolean;
}

type RuntimeAssetLoader = (
  platformId: string,
  options?: { readonly signal?: AbortSignal }
) => Promise<LoadedRuntimeAsset>;

export interface RuntimeLifecycleServiceDeps {
  readonly manager?: RuntimeConnectionManager;
  readonly provisioner?: WslProvisioner;
  readonly now?: () => number;
  readonly loadRuntimeAsset?: RuntimeAssetLoader;
  /** Mints the credential the bootstrapped machine dials back with. */
  readonly pairing?: RuntimePairingService;
  /** Read per call, not per construction: config reloads without a restart. */
  readonly publicUrl?: () => string;
  /** Builds the channel for every command sent over ssh; injected so tests never spawn ssh. */
  readonly commandRunner?: (config: SshEnvironmentConfig) => RuntimeCommandRunner;
  /** What still runs on an environment before its connection is replaced. */
  readonly readWork?: (userId: string, environmentId: string) => Promise<RuntimeWork>;
}

export function createRuntimeLifecycleService(
  overrides: RuntimeLifecycleServiceDeps = {}
): RuntimeLifecycleService {
  const manager = overrides.manager ?? getRuntimeConnectionManager();
  const provisioner = overrides.provisioner ?? wslProvisioner;
  const now = overrides.now ?? Date.now;
  const loadRuntimeAsset = overrides.loadRuntimeAsset ?? loadRuntimeReleaseBytes;
  const pairing = overrides.pairing ?? runtimePairingService;
  const publicUrl = overrides.publicUrl ?? (() => getConfig().server.publicUrl);
  const commandRunner = overrides.commandRunner ?? createSshCommandRunner;
  const readWork = overrides.readWork ?? readRuntimeWork;

  const activeByEnvironment = new Map<string, ActiveRun>();
  const activeByRun = new Map<string, ActiveRun>();
  const recentStreams = createRecentRunStreams();

  /**
   * The connected build's detailed surface for the panel, or undefined. A
   * peer that cannot answer costs the view this one line, never the view.
   */
  const discoverImplementation = async (userId: string, environmentId: string) => {
    try {
      return await manager.discoverImplementation(userId, environmentId);
    } catch {
      // Reported once per failed connection by the discovery cache, which
      // re-throws the cached failure on every later read; logging here would
      // repeat it on each panel load.
      return undefined;
    }
  };

  const installKey = (userId: string, environmentId: string): string =>
    `${userId}:${environmentId}`;

  /**
   * Refuses a second run for an environment that already has one.
   *
   * Reads the whole map, not just installs: a run owns the environment's log
   * stream, and two of them writing to it is the conflict this prevents
   * regardless of what either is doing. The message names which kind is in the
   * way, because "cancel it or wait" is only actionable if you can find it.
   */
  const refuseSecondRun = (userId: string, environmentId: string): void => {
    const active = activeByEnvironment.get(installKey(userId, environmentId));
    if (!active) return;
    throw new RuntimeLifecycleUnavailableError(
      active.kind === 'download'
        ? `A runtime download is already running for environment "${environmentId}".`
        : `A runtime install is already running for environment "${environmentId}".`,
      409
    );
  };

  /** Registers a new streamed run as the one active run for its environment. */
  const beginRun = (userId: string, environmentId: string, kind: ActiveRunKind): ActiveRun => {
    const run: ActiveRun = {
      kind,
      runId: generateId(),
      userId,
      environmentId,
      startedAt: now(),
      stream: createRunEventStream(),
      abort: new AbortController(),
    };
    activeByEnvironment.set(installKey(userId, environmentId), run);
    activeByRun.set(run.runId, run);
    recentStreams.remember(run.runId, userId, run.stream);
    return run;
  };

  const finish = (
    run: ActiveRun,
    status: Extract<InstallStreamEvent, { type: 'exit' }>['status'],
    code: number | null
  ): void => {
    if (run.stream.closed) return;
    run.stream.publish({
      type: 'exit',
      code,
      status,
      truncated: false,
      durationMs: Math.max(0, now() - run.startedAt),
      done: true,
    });
    run.stream.close();
    activeByEnvironment.delete(installKey(run.userId, run.environmentId));
    activeByRun.delete(run.runId);
  };

  /**
   * Runs `body` past the request that started it and finishes the run with its
   * outcome. A body that throws after a cancel ends `cancelled`, so it calls
   * `signal.throwIfAborted()` at each point where a cancel still counts; past the
   * last one, what already landed is reported as it is.
   */
  const runDetached = (run: ActiveRun, body: () => Promise<'succeeded' | 'failed'>): void => {
    void (async () => {
      try {
        const outcome = await body();
        finish(run, outcome, outcome === 'succeeded' ? 0 : 1);
      } catch (error) {
        if (run.abort.signal.aborted) {
          finish(run, 'cancelled', null);
          return;
        }
        run.stream.log(failureLineFor(error, run.runId, run.environmentId), 'stderr');
        finish(run, 'failed', 1);
      }
    })();
  };

  /**
   * Fetches and verifies the matching runtime into the hub's cache, and stops.
   *
   * Nothing here touches the target machine, which is the point: it is the
   * half of a provision that is worth keeping when somebody declines the other
   * half. The bytes are checksum-verified against the release on the way in —
   * an unverified download left on disk with a path printed next to it would be
   * worse than no download at all.
   */
  const startStagedDownload = (input: {
    readonly userId: string;
    readonly environmentId: string;
    readonly transportKind: EnvironmentTransportKind;
    readonly health: RuntimeHealthReport | null;
  }): RuntimeLifecycleStartResponse => {
    const { userId, environmentId } = input;
    if (input.transportKind !== 'wsl' && input.transportKind !== 'ssh') {
      throw new RuntimeLifecycleUnavailableError(
        `Staging a runtime download is not available for ${input.transportKind} environments. The hub does not install to them, so a copy in its cache would move nothing closer to that machine.`,
        409
      );
    }
    if (isDevelopmentVersion(getVersion())) {
      throw new RuntimeLifecycleUnavailableError(
        'This MangoStudio runs from a source checkout, so no release publishes a runtime to download. Build one from the repository root instead.',
        409
      );
    }

    const staged = stagedRuntimeAssetFor(input.transportKind, input.health);
    if (!staged) {
      throw new RuntimeLifecycleUnavailableError(
        'This hub does not know which build that machine needs yet. Connect it once so it reports its platform, then download the matching runtime.',
        409
      );
    }

    refuseSecondRun(userId, environmentId);

    const run = beginRun(userId, environmentId, 'download');
    const { runId, stream } = run;
    const { signal } = run.abort;

    stream.log(
      `Downloading ${staged.assetName} into the hub cache. Nothing is written to the target machine.`
    );

    runDetached(run, async () => {
      const asset = await loadRuntimeAsset(staged.platformId, { signal });
      signal.throwIfAborted();

      if (!asset.cached) {
        // A path is the product of a successful download, so those lines keep
        // it; a failed write stages nothing, and the hub's directory layout
        // is only worth the log.
        logger.warn('runtime_cache_write_failed', {
          runId,
          environmentId,
          reason: 'cache-write-failed',
          cacheDir: runtimeCacheDir(staged.version),
          stagedPath: staged.path,
        });
        stream.log(
          `Verified ${staged.assetName} but the hub could not write it to its runtime cache, so nothing is staged. Check that the hub's cache directory is writable and retry. Details are in the hub log.`,
          'stderr'
        );
        return 'failed';
      }

      // Describes what the cache actually holds. A release that published no
      // raw runtime for this platform is served from its archive instead, so
      // the path and the checksum line have to name the archive — the raw
      // ones would point at a file that is not there. Pinned to the digest
      // this run just verified rather than reusing `staged.verify`, which
      // was built before the download and describes whatever was cached
      // then, not the bytes that just landed.
      const landed =
        stagedRuntimeAssetFor(input.transportKind, input.health, {
          fromArchive: asset.fromArchive,
          pinnedDigest: asset.digest.replace(/^sha256:/, ''),
        }) ?? staged;
      const line = asset.fromArchive
        ? `This release publishes no standalone runtime for ${staged.platformId}; its platform archive is cached at ${landed.path} instead.`
        : `Verified and cached at ${landed.path}`;
      stream.log(line);
      stream.log(landed.verify);
      return 'succeeded';
    });

    return { runId };
  };

  return {
    async getView(userId, environmentId, options) {
      const record =
        environmentId === LOCAL_ENVIRONMENT_ID
          ? null
          : await environmentRepository.find(userId, environmentId);
      if (environmentId !== LOCAL_ENVIRONMENT_ID && !record) {
        throw new RuntimeLifecycleUnavailableError(`Environment "${environmentId}" was not found.`);
      }

      let status = manager.getStatus(userId, environmentId);
      if (status.state === 'connected') {
        // Prefer a fresh health read so the panel shows version/digest rather
        // than waiting for the background freshness window. Re-read after it:
        // the refresh replaces the cached manifest this view reports from.
        await manager.refreshManifest(userId, environmentId).catch(() => undefined);
        status = manager.getStatus(userId, environmentId);
      }

      const cached = manager.getCachedHealth(userId, environmentId);
      const transportKind =
        environmentId === LOCAL_ENVIRONMENT_ID ? 'in-process' : (record?.transportKind ?? 'stdio');

      // `platformId` first: it alone tells musl from glibc.
      const platformHint =
        cached?.health.platformId ??
        (cached?.health.platform && cached.health.arch
          ? `${cached.health.platform}-${cached.health.arch}`
          : undefined);

      const slotBytes =
        options?.includeSlotBytes && record
          ? await readSlotBytes(record, provisioner, commandRunner).catch(() => null)
          : null;

      const managedPush =
        transportKind !== 'ssh'
          ? true
          : !environmentConfigFor('ssh', record?.config).remoteRuntimePath?.trim();

      return buildRuntimeLifecycleView({
        transportKind,
        health: cached?.health ?? null,
        readAtMs: cached?.readAtMs ?? null,
        connected: status.state === 'connected',
        nowMs: now(),
        platformHint,
        slotBytes,
        runtimeRemoval: record
          ? runtimeRemovalFor(record, await environmentRepository.listOfKind(record.transportKind))
          : undefined,
        managedPush,
        stagedRuntime: await resolveStagedRuntime(transportKind, cached?.health ?? null),
        ...(status.state === 'connected'
          ? {
              implementation: await discoverImplementation(userId, environmentId),
              enforcesPathPolicy: status.manifest?.enforcesPathPolicy === true,
              directoryHashDomain: directoryHashDomainOf(status.manifest?.directoryHashDomain),
              publishesWindowsSlot: status.manifest?.publishesWindowsSlot === true,
            }
          : {}),
      });
    },

    async startInstall(userId, environmentId, body) {
      if (environmentId === LOCAL_ENVIRONMENT_ID) {
        throw new RuntimeLifecycleUnavailableError(
          'The Local environment ships with MangoStudio; it cannot be installed from the card.',
          409
        );
      }

      const record = await environmentRepository.find(userId, environmentId);
      if (!record) {
        throw new RuntimeLifecycleUnavailableError(`Environment "${environmentId}" was not found.`);
      }

      const action = body.action;
      const cached = manager.getCachedHealth(userId, environmentId);
      const status = manager.getStatus(userId, environmentId);
      const sshCustomPath =
        record.transportKind === 'ssh' &&
        Boolean(environmentConfigFor('ssh', record.config).remoteRuntimePath?.trim());
      const canPushOutOfBand = record.transportKind === 'wsl' || record.transportKind === 'ssh';

      // Staging stops before every gate below, because every gate below is
      // about writing to someone else's machine. This writes to the hub's own
      // cache and stops: no consent to honour, no push target to be wrong
      // about, and useful precisely when the push gates say no.
      if (action === 'download') {
        return startStagedDownload({
          userId,
          environmentId,
          transportKind: record.transportKind,
          health: cached?.health ?? null,
        });
      }

      const canUpdateLive =
        action === 'upgrade' &&
        cached !== null &&
        canUpdateOverLiveConnection({
          transportKind: record.transportKind,
          health: cached.health,
          connected: status.state === 'connected',
          managedPush: !sshCustomPath,
          publishesWindowsSlot: status.manifest?.publishesWindowsSlot === true,
        });

      if (!canPushOutOfBand && !canUpdateLive) {
        throw new RuntimeLifecycleUnavailableError(
          `Runtime ${action} over the hub is not available for ${record.transportKind} environments. A connected, update-capable runtime can be upgraded in place.`,
          409
        );
      }

      if (sshCustomPath) {
        throw new RuntimeLifecycleUnavailableError(
          `This SSH environment uses a custom runtime path (${DEFAULT_SSH_RUNTIME_PATH} is the managed slot). Install or upgrade that binary on the host, or clear remoteRuntimePath to use hub-managed push.`,
          409
        );
      }

      // Every action here writes the same bytes through the same helper, so the
      // gate covers `install` too: leaving it open would make a machine's
      // "no hub-driven updates" answer one button-click wide. The push runs on
      // the user's own credentials out of band, where the runtime cannot refuse
      // it — this check is the enforcement, not a hint.
      if (cached?.health?.allow?.update === false) {
        throw new RuntimeLifecycleUnavailableError(
          'This machine denied hub-driven runtime updates (`allow.update`). Change consent with setup before installing, reinstalling or upgrading.',
          409
        );
      }

      refuseSecondRun(userId, environmentId);

      const run = beginRun(userId, environmentId, 'install');
      const { stream } = run;
      const { signal } = run.abort;

      const forceReplace = action === 'reinstall';
      const targetLabel =
        record.transportKind === 'wsl'
          ? environmentConfigFor('wsl', record.config).distro
          : record.transportKind === 'ssh'
            ? environmentConfigFor('ssh', record.config).host
            : record.name;

      stream.log(`Starting runtime ${action} for "${targetLabel}" (hub ${getVersion()}).`);

      runDetached(run, async () => {
        if (canUpdateLive) {
          await updateOverLiveConnection({
            userId,
            environmentId,
            transportKind: record.transportKind,
            health: cached.health,
            publishesWindowsSlot: status.manifest?.publishesWindowsSlot === true,
            manager,
            loadRuntimeAsset,
            stream,
            signal,
          });
        } else if (record.transportKind === 'wsl') {
          await provisioner.ensure(environmentConfigFor('wsl', record.config).distro, {
            signal,
            force: forceReplace,
            onTransferProgress: transferProgressPublisher(stream),
          });
        } else if (record.transportKind === 'ssh') {
          const config = environmentConfigFor('ssh', record.config);
          await pushRuntimeOverSsh(commandRunner(config), config.host, stream, signal, {
            force: forceReplace,
            loadRuntimeAsset,
          });
        } else {
          throw new RuntimeLifecycleUnavailableError(
            `Runtime ${action} is not available for ${record.transportKind} environments.`,
            409
          );
        }
        signal.throwIfAborted();
        stream.log(`Runtime ${action} finished for "${targetLabel}".`);
        if (canUpdateLive) {
          await manager
            .connect(userId, environmentId, { force: true })
            .then(() => manager.refreshManifest(userId, environmentId))
            .catch(() => undefined);
        } else {
          await moveToInstalledRuntime({
            userId,
            environmentId,
            label: targetLabel,
            manager,
            readWork,
            stream,
          });
        }
        // A cancel from here on is too late: the runtime is installed.
        return 'succeeded';
      });

      return { runId: run.runId };
    },

    async startSetup(userId, environmentId, body) {
      if (environmentId === LOCAL_ENVIRONMENT_ID) {
        throw new RuntimeLifecycleUnavailableError(
          'Local consent is recorded on this machine with mangostudio-runtime setup.',
          409
        );
      }
      const record = await environmentRepository.find(userId, environmentId);
      if (!record) {
        throw new RuntimeLifecycleUnavailableError(`Environment "${environmentId}" was not found.`);
      }
      if (record.transportKind !== 'ssh') {
        throw new RuntimeLifecycleUnavailableError(
          'Setup-over-ssh is only available for SSH environments.',
          409
        );
      }

      const config = environmentConfigFor('ssh', record.config);
      const runner = commandRunner(config);
      const allow = resolveSetupAllow(body);
      const command = buildSetupCommand(body, allow, sshRuntimePath(config));
      const result = await runner(command.script, { args: command.args, timeoutMs: 60_000 });
      if (result.exitCode !== 0) {
        // The command's output names the host and whatever the remote shell
        // printed, so the client gets the classified cause and the route logs the
        // output with the environment id (see `environmentError`).
        const output = result.stderr.trim() || result.stdout.trim();
        const failure = classifyRemoteFailure({ exitCode: result.exitCode, output });
        throw new EnvironmentServiceError(failure.message, 409, {
          reason: failure.reason,
          diagnostic: `Setup on "${config.host}" failed: ${output || `exit ${result.exitCode}`}`,
          environmentId,
        });
      }

      await manager
        .connect(userId, environmentId, { force: true })
        .then(() => manager.refreshManifest(userId, environmentId))
        .catch(() => undefined);
      return this.getView(userId, environmentId);
    },

    async startPairedBootstrap(userId, environmentId, body) {
      const record = await environmentRepository.find(userId, environmentId);
      if (!record) {
        throw new RuntimeLifecycleUnavailableError(`Environment "${environmentId}" was not found.`);
      }
      if (record.transportKind !== 'websocket') {
        throw new RuntimeLifecycleUnavailableError(
          'Bootstrapping over ssh applies to a paired environment; this one uses a different transport.',
          409
        );
      }
      // The push writes the managed slot and nothing else, so a custom path
      // would consent, pair and supervise a binary this run never installed.
      if (body.ssh.remoteRuntimePath?.trim()) {
        throw new RuntimeLifecycleUnavailableError(
          `Bootstrapping installs into the managed slot (${DEFAULT_SSH_RUNTIME_PATH}); it cannot target a custom runtime path.`,
          400
        );
      }
      const endpoint = runtimeDialEndpoint(publicUrl());
      if (!endpoint) {
        throw new RuntimeLifecycleUnavailableError(
          'MangoStudio does not know its own public address, so it cannot tell that machine where to dial. Set `publicUrl` under `[server]` in config.toml (or PUBLIC_URL) first.',
          409
        );
      }
      refuseSecondRun(userId, environmentId);

      const run = beginRun(userId, environmentId, 'install');
      run.stream.log(`Setting up "${body.ssh.host}" to dial ${endpoint} (hub ${getVersion()}).`);

      runDetached(run, async () => {
        const outcome = await runPairedBootstrap({
          userId,
          environmentId,
          body,
          endpoint,
          runner: commandRunner(body.ssh),
          loadRuntimeAsset,
          pairing,
          manager,
          stream: run.stream,
          signal: run.abort.signal,
        });
        run.abort.signal.throwIfAborted();
        // `unsupervised` is a success: everything this hub can do over ssh
        // landed, and the console already named the one step left. Only a
        // machine that was supposed to dial in and did not is a failure.
        return outcome === 'no-dial-in' ? 'failed' : 'succeeded';
      });

      return { runId: run.runId };
    },

    getRunStream(runId, userId) {
      return Promise.resolve(recentStreams.find(runId, userId)?.subscribe() ?? null);
    },

    cancel(runId, userId) {
      const run = activeByRun.get(runId);
      if (run?.userId !== userId) return Promise.resolve(false);
      // Aborting alone, not finishing here too: the run's own async body — the
      // one place that knows whether cleanup (e.g. revoking a just-issued
      // pairing credential) is still in flight — is what calls `finish` once
      // it actually unwinds. Finishing eagerly freed `activeByEnvironment`
      // before that cleanup ran, so an immediate retry could mint a new
      // credential that the cancelled run's still-pending revoke then deleted.
      run.abort.abort();
      return Promise.resolve(true);
    },

    hasActiveInstall(userId, environmentId) {
      return activeByEnvironment.get(installKey(userId, environmentId))?.kind === 'install';
    },

    cancelForEnvironment(userId, environmentId) {
      const run = activeByEnvironment.get(installKey(userId, environmentId));
      if (!run) return false;
      // Aborted rather than finished here, for the reason `cancel` gives: the
      // run's own body unwinds it once whatever it holds is released.
      run.abort.abort();
      return true;
    },
  };
}

export const runtimeLifecycleService = createRuntimeLifecycleService();

interface MoveToInstalledRuntimeInput {
  readonly userId: string;
  readonly environmentId: string;
  readonly label: string;
  readonly manager: RuntimeConnectionManager;
  readonly readWork: (userId: string, environmentId: string) => Promise<RuntimeWork>;
  readonly stream: RunLog;
}

/**
 * Connects to the runtime an out-of-band push just wrote. The push does not touch
 * the process a live connection talks to, so that connection is closed first:
 * `connect` would otherwise return it, and the environment would stay on the old
 * runtime.
 *
 * Closing it ends whatever runs over it. When something does, the connection stays
 * and the log says what is in the way and what to do, since the new runtime is
 * installed either way and the user can pick the moment. Nothing here fails the run.
 */
async function moveToInstalledRuntime(input: MoveToInstalledRuntimeInput): Promise<void> {
  const { userId, environmentId, label, manager, stream } = input;
  if (manager.getStatus(userId, environmentId).state === 'connected') {
    const work = describeRuntimeWork(await input.readWork(userId, environmentId));
    if (work) {
      stream.log(
        `"${label}" still uses the previous runtime because of work running on it: ${work}. The new runtime is installed. When the work is done, disconnect and connect the environment to use it.`,
        'stderr'
      );
      return;
    }
    manager.disconnect(userId, environmentId);
  }
  try {
    await manager.connect(userId, environmentId, { force: true });
    await manager.refreshManifest(userId, environmentId);
  } catch (error) {
    // A first install always ends here: the runtime refuses to serve before setup.
    if (error instanceof RemoteError && error.details?.sshFailureReason === 'setup-pending') {
      stream.log('Installed. Next, choose its permissions.');
      return;
    }
    logger.warn('reconnect_after_install_failed', {
      environmentId,
      error: error instanceof Error ? error.message : String(error),
    });
    stream.log(
      `The runtime is installed, but the hub could not connect to "${label}". Connect the environment to see why.`,
      'stderr'
    );
    return;
  }
  const { runtimeVersion } = manager.getStatus(userId, environmentId);
  stream.log(`"${label}" is connected on runtime ${runtimeVersion ?? 'of an unknown version'}.`);
}

interface LiveUpdateInput {
  readonly userId: string;
  readonly environmentId: string;
  readonly transportKind: EnvironmentTransportKind;
  readonly health: RuntimeHealthReport;
  /** Whether the connected peer declared Windows slot publication. */
  readonly publishesWindowsSlot: boolean;
  readonly manager: RuntimeConnectionManager;
  readonly loadRuntimeAsset: RuntimeAssetLoader;
  readonly stream: RunLog;
  readonly signal: AbortSignal;
}

async function updateOverLiveConnection(input: LiveUpdateInput): Promise<void> {
  if (input.health.platform === 'win32' && !input.publishesWindowsSlot) {
    throw new RuntimeLifecycleUnavailableError(
      'This Windows runtime is too old to publish a slot in place. Upgrade it with "mangostudio-runtime install" from a newer download, then live updates work from here.',
      409
    );
  }
  const version = getVersion();
  const platformId = input.health.platformId;
  if (!platformId) {
    throw new RuntimeLifecycleUnavailableError(
      'This runtime did not report an exact release platform identity. Upgrade it through its install path before using live updates.',
      409
    );
  }
  input.stream.log(`Loading the checksummed ${platformId} runtime for ${version}…`);
  const asset = await input.loadRuntimeAsset(platformId, { signal: input.signal });
  if (asset.fromArchive) {
    throw new RuntimeAssetLoadError(
      `Release ${version} has no raw ${platformId} runtime binary. Live update never streams an archive as executable bytes.`
    );
  }
  const client = await input.manager.getClient(input.userId, input.environmentId);
  const progress = transferProgressPublisher(input.stream);
  let expectedDisconnect = false;
  let transferStarted = false;

  try {
    const result = await streamRuntimeUpdate({
      client: client.update,
      version,
      digest: asset.digest,
      bytes: asset.bytes,
      signal: input.signal,
      onProgress: progress,
      onSessionOpen: () => {
        transferStarted = true;
      },
      beforeCommit: () => {
        expectedDisconnect = true;
        input.manager.expectUpdateDisconnect(input.userId, input.environmentId);
      },
    });

    if (result.restart === 'manual') {
      input.manager.clearExpectedUpdateDisconnect(input.userId, input.environmentId);
      input.stream.log(
        `Runtime ${version} is installed. Restart this manually launched runtime to use it.`
      );
      return;
    }

    const budgetMs = restartBudgetMs(input.health.platform);
    input.stream.log(
      input.health.platform === 'win32'
        ? `Runtime ${version} is installed; waiting for the supervised restart, which Task Scheduler holds for about a minute…`
        : `Runtime ${version} is installed; waiting for the supervised restart…`
    );
    await waitForRuntimeDisconnect(input.manager, input.userId, input.environmentId, input.signal);
    if (input.transportKind === 'websocket') {
      await waitForRuntimeVersion(
        input.manager,
        input.userId,
        input.environmentId,
        version,
        input.signal,
        budgetMs
      );
    } else {
      await reconnectWithinBudget(
        input.manager,
        input.userId,
        input.environmentId,
        input.signal,
        budgetMs
      );
    }
    await input.manager.refreshManifest(input.userId, input.environmentId);
    const status = input.manager.getStatus(input.userId, input.environmentId);
    if (status.state !== 'connected' || status.runtimeVersion !== version) {
      throw new Error(
        `Runtime restart did not report version ${version}; it reported ${status.runtimeVersion ?? status.state}.`
      );
    }
    input.stream.log(`Runtime reconnected on ${version}; version drift cleared.`);
  } catch (error) {
    // Two answers prove the commit did not land. `RUNTIME_UPDATE_REFUSED` also
    // proves the peer kept no session: every path of it either never staged or
    // discarded on its way out. A `DENIED` is the runtime's guard refusing
    // before any handler runs, so it proves no commit but not an empty slot: a
    // withdrawal that lands mid-transfer leaves the staged file and its session
    // in place. The client has already translated it, so it is never a
    // `RemoteError` here. A cancel, a timeout or a dead transport also come
    // back typed, and none of them says what the far side did with the transfer.
    const discardedByPeer = error instanceof RemoteError && error.code === RUNTIME_UPDATE_REFUSED;
    const commitMayHaveLanded = expectedDisconnect && !discardedByPeer && !isDeniedRefusal(error);
    const stillServing =
      input.manager.getStatus(input.userId, input.environmentId).state === 'connected';
    if (expectedDisconnect && !(commitMayHaveLanded && stillServing)) {
      // Either the commit did not land, so no handoff is coming and a stale
      // expectation would swallow the next real crash's backoff. Or the runtime
      // left for its restart and this run stopped waiting for it: the hub cannot
      // dial a paired machine, so nothing else would take back "updating".
      input.manager.clearExpectedUpdateDisconnect(input.userId, input.environmentId);
    }
    if (transferStarted && !discardedByPeer && !commitMayHaveLanded) {
      // There is deliberately no fourth protocol method. Dropping the
      // connection releases the runtime's definition, which discards the
      // staged file, so a transfer that died mid-stream does not leave a
      // session refusing every ordinary call until it expires. Dial-in
      // runtimes redial on their own.
      input.manager.disconnectIfCurrent(input.userId, input.environmentId, client);
    }
    throw error;
  }
}

/**
 * Whether a failed update call is the runtime answering `DENIED`, whatever the
 * reason: consent withdrawn, or any other policy. `RuntimeClient` translates a
 * wire `DENIED` into one of the two errors; a raw `RemoteError` is the shape a
 * client that skips the translation would throw.
 */
function isDeniedRefusal(error: unknown): boolean {
  return (
    error instanceof RuntimeConsentDeniedError ||
    error instanceof RuntimePolicyDeniedError ||
    (error instanceof RemoteError && error.code === RESERVED_ERROR_CODES.DENIED)
  );
}

async function waitForRuntimeDisconnect(
  manager: RuntimeConnectionManager,
  userId: string,
  environmentId: string,
  signal: AbortSignal,
  timeoutMs = 10_000
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (manager.getStatus(userId, environmentId).state === 'connected') {
    signal.throwIfAborted();
    if (Date.now() >= deadline) {
      throw new Error('Runtime published the update but did not exit for its supervised restart.');
    }
    await Bun.sleep(100);
  }
}

const RESTART_BUDGET_MS = 60_000;
const WINDOWS_RESTART_BUDGET_MS = 240_000;

/**
 * How long a committed peer has to come back before the run calls it failed.
 *
 * A supervised Windows runtime is a Scheduled Task with `-RestartInterval 1
 * minute` — Task Scheduler's own floor, not a number this repo picked — so a
 * win32 peer that exits for its restart is deliberately gone for about that
 * minute before the supervisor even tries. The POSIX budget of one minute is
 * exactly that interval with nothing left for the boot and hello after it, so
 * win32 gets four: the interval, a retry of it if the first launch loses a
 * race with the swap, and room to hand shake.
 *
 * @example
 * restartBudgetMs('win32'); // 240_000
 * restartBudgetMs('linux'); // 60_000
 */
export function restartBudgetMs(platform: string | undefined): number {
  return platform === 'win32' ? WINDOWS_RESTART_BUDGET_MS : RESTART_BUDGET_MS;
}

/**
 * Dials the peer until it answers or the budget runs out.
 *
 * The hub-dialled transports have to reach out themselves, and the first reach
 * lands inside the supervisor's restart interval — on Windows always, and on a
 * slow boot anywhere. One attempt reports a peer that is merely not back yet
 * as an upgrade that failed, with `current` already pointing at the new bytes.
 */
async function reconnectWithinBudget(
  manager: RuntimeConnectionManager,
  userId: string,
  environmentId: string,
  signal: AbortSignal,
  timeoutMs: number
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    signal.throwIfAborted();
    try {
      await manager.connect(userId, environmentId, { force: true });
      return;
    } catch (error) {
      if (Date.now() >= deadline) throw error;
      await Bun.sleep(1_000);
    }
  }
}

async function waitForRuntimeVersion(
  manager: RuntimeConnectionManager,
  userId: string,
  environmentId: string,
  version: string,
  signal: AbortSignal,
  timeoutMs = RESTART_BUDGET_MS
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    signal.throwIfAborted();
    const status = manager.getStatus(userId, environmentId);
    if (status.state === 'connected' && status.runtimeVersion === version) return;
    await Bun.sleep(200);
  }
  throw new Error(`Runtime did not reconnect on version ${version} after its update.`);
}

/**
 * Installs the matching runtime in the managed slot of the machine behind
 * `runner`, unless it already reports this hub's version.
 */
export async function pushRuntimeOverSsh(
  runner: RuntimeCommandRunner,
  host: string,
  stream: RunLog,
  signal: AbortSignal,
  options: { readonly force?: boolean; readonly loadRuntimeAsset?: RuntimeAssetLoader } = {}
): Promise<void> {
  const version = getVersion();

  // A published release's bytes never change, so a remote already reporting
  // this exact version needs nothing pushed — the same "version equality
  // settles it for a release" fast path the WSL provisioner uses, without
  // paying for a platform probe or a download first. Reinstall forces a
  // replace even when the version already matches.
  if (!options.force && !isDevelopmentVersion(version)) {
    const current = await runner(runtimeVersionScript('remote'), {
      timeoutMs: 15_000,
      signal,
    }).catch(() => null);
    if (current?.exitCode === 0 && current.stdout.trim() === version) {
      stream.log(`Runtime on "${host}" already reports version ${version}; nothing to push.`);
      return;
    }
  }

  if (signal.aborted) return;

  const probe = await runner(PLATFORM_PROBE_SCRIPT, { timeoutMs: 30_000, signal });
  // Only a cancel ends the run quietly. `probe.signal` is also set when the
  // runner's own timeout killed a probe that hung, and that is a failure.
  if (signal.aborted) return;
  if (probe.exitCode !== 0) {
    throw new RuntimePushError(`Could not probe "${host}": ${describeResult(probe)}`, {
      remote: remoteOutputOf(probe),
    });
  }
  const platformProbe = parsePlatformProbe(probe.stdout);
  if (!platformProbe.ok) {
    throw new RuntimePushError(
      `Could not read what "${host}" reported about itself: ${platformProbe.raw || '(nothing)'}`
    );
  }
  const platformId = resolveRuntimePlatformId(platformProbe);
  if (!platformId) {
    throw new RuntimePushError(
      `Could not tell which runtime build "${host}" needs (${platformProbe.kernel} ${platformProbe.machine}).`
    );
  }

  stream.log(`Resolved platform ${platformId}; loading release asset…`);
  if (signal.aborted) return;

  const asset = await (options.loadRuntimeAsset ?? loadRuntimeReleaseBytes)(platformId, { signal });
  if (signal.aborted) return;
  if (asset.offlineCache) {
    // The release could not be reached and the hub's own cache answered for it.
    // Said in the install log rather than only in a diagnostic one: this stream
    // is what somebody is watching while the push happens.
    stream.log(
      `Could not reach the ${version} release; using the runtime already verified in this hub's cache.`
    );
  }
  const onProgress = transferProgressPublisher(stream);
  await pushRuntimeBinary({
    runner,
    slot: 'remote',
    version,
    bytes: asset.bytes,
    fromArchive: asset.fromArchive,
    timeoutMs: 600_000,
    signal,
    onStdinProgress: (written) => onProgress(written, asset.bytes.byteLength),
  });
}

/** Where a paired bootstrap got to. Every outcome leaves a usable machine. */
export type PairedBootstrapOutcome =
  /** The unit is installed and the runtime has dialed in. */
  | 'connected'
  /** Provisioned, consented and paired; nothing supervises it yet. */
  | 'unsupervised'
  /** The unit is installed, but nothing dialed this hub within the window. */
  | 'no-dial-in';

interface PairedBootstrapInput {
  readonly userId: string;
  readonly environmentId: string;
  readonly body: RuntimePairedBootstrapBody;
  /** `wss://…/api/runtime`, already resolved from the hub's public URL. */
  readonly endpoint: string;
  readonly runner: RuntimeCommandRunner;
  /** Defaults to the release loader, like {@link pushRuntimeOverSsh}. */
  readonly loadRuntimeAsset?: RuntimeAssetLoader;
  readonly pairing: RuntimePairingService;
  readonly manager: RuntimeConnectionManager;
  readonly stream: RunLog;
  readonly signal: AbortSignal;
  /**
   * How long to wait for the supervised runtime to appear on the hub's socket.
   * A seam: the default is the only value production uses, and a test that had
   * to sit out a real minute to cover the timeout would not be written.
   */
  readonly dialInTimeoutMs?: number;
}

const DIAL_IN_TIMEOUT_MS = 60_000;

/**
 * Turns an ssh-reachable machine into one that dials this hub by itself.
 *
 * Four things happen in order, and each is a call an earlier plan already
 * ships: the runtime is pushed into the managed slot, consent is recorded with
 * `setup`, a pairing credential is minted and handed to `connect` on stdin, and
 * a user-level service is installed to keep `connect` running. Only the last
 * two commands are new; the first two are the same helpers the environment card
 * calls.
 *
 * The credential never leaves the hub as a response: it is issued here and
 * piped straight into the ssh channel, so no browser ever holds a machine
 * credential it has no use for.
 *
 * A failed `service install` is not a failed onboarding. The machine is
 * provisioned, consented and holds a working credential at that point — what is
 * missing is a supervisor, which usually needs a decision at the machine (root
 * for linger, or a login session for the bus). That returns `unsupervised` with
 * the runtime's own refusal and the one command that finishes it, rather than
 * discarding four successful steps.
 *
 * Taking a {@link RuntimeCommandRunner} rather than building one keeps the
 * whole sequence exercisable with a fake runner, ssh never spawned.
 */
export async function runPairedBootstrap(
  input: PairedBootstrapInput
): Promise<PairedBootstrapOutcome> {
  const { body, runner, stream, signal } = input;

  await pushRuntimeOverSsh(runner, body.ssh.host, stream, signal, {
    loadRuntimeAsset: input.loadRuntimeAsset,
  });
  signal.throwIfAborted();

  stream.log(`Recording consent on "${body.ssh.host}" (${body.consent.profile}).`);
  const setup = buildSetupCommand(
    body.consent,
    resolveSetupAllow(body.consent),
    DEFAULT_SSH_RUNTIME_PATH
  );
  const setupResult = await runner(setup.script, {
    args: setup.args,
    timeoutMs: 60_000,
    signal,
  });
  signal.throwIfAborted();
  if (setupResult.exitCode !== 0) {
    throw sshStepFailure('Recording consent', body.ssh, setupResult);
  }

  // Issued only now: an earlier mint would be a live credential for a machine
  // that had not yet agreed to anything.
  const issued = await input.pairing.issue(input.userId, input.environmentId);
  try {
    stream.log('Storing the pairing credential on that machine.');
    const bootstrap = buildConnectBootstrapCommand(DEFAULT_SSH_RUNTIME_PATH, input.endpoint);
    const bootstrapResult = await runner(bootstrap.script, {
      args: bootstrap.args,
      stdin: new TextEncoder().encode(issued.token),
      timeoutMs: 120_000,
      signal,
    });
    signal.throwIfAborted();
    if (bootstrapResult.exitCode !== 0) {
      throw sshStepFailure('Pairing', body.ssh, bootstrapResult);
    }

    stream.log('Installing the service that keeps it connected.');
    const service = buildServiceInstallCommand(DEFAULT_SSH_RUNTIME_PATH);
    const serviceResult = await runner(service.script, {
      args: service.args,
      timeoutMs: 120_000,
      signal,
    });
    signal.throwIfAborted();
    if (serviceResult.exitCode !== 0) {
      // The runtime's refusals are typed and carry their own fix; pass them
      // through verbatim rather than restating them less accurately.
      stream.log(serviceResult.stderr.trim() || serviceResult.stdout.trim(), 'stderr');
      stream.log(
        `"${body.ssh.host}" is provisioned, consented and paired, but nothing keeps it running yet. Fix the above and run "${DEFAULT_SSH_RUNTIME_PATH} service install --mode connect" there, or start it once with "${DEFAULT_SSH_RUNTIME_PATH} connect" — the hub URL and credential are already stored.`
      );
      return 'unsupervised';
    }
    // A zero exit only means the unit was enabled and started. Enabling linger
    // is best-effort inside it — it needs root, so `attemptEnableLinger` warns
    // on stderr and keeps going rather than failing the install — which means a
    // "successful" install here can still not survive logout. Surface that
    // warning instead of discarding it now that the exit code passed the check
    // above; the paired end state's persistence promise depends on it.
    const serviceWarnings = serviceResult.stderr.trim();
    if (serviceWarnings) {
      stream.log(serviceWarnings, 'stderr');
    }
  } catch (error) {
    // The token minted above never made it into a working, supervised setup —
    // pairing failed, or the run was cancelled mid-transfer. Either way it is
    // a live credential nothing legitimate holds; kill it rather than leaving
    // it to sit unused and unexpiring. A cancelled service install still
    // returns `unsupervised` above and keeps its credential on purpose.
    await input.pairing.revoke(input.userId, input.environmentId).catch(() => undefined);
    throw error;
  }

  stream.log('Waiting for the runtime to dial in…');
  const connected = await waitForRuntimeDialIn(
    input.manager,
    input.userId,
    input.environmentId,
    signal,
    input.dialInTimeoutMs ?? DIAL_IN_TIMEOUT_MS
  );
  if (!connected) {
    stream.log(
      // `service status` is the runtime's own command and answers on both
      // supported targets; `journalctl` does not exist on macOS, and this is
      // the only diagnostic a `no-dial-in` run prints, so naming a Linux-only
      // one would leave half the supported targets with nothing to run.
      `The service is installed on "${body.ssh.host}", but nothing has dialed ${input.endpoint} yet. Check that the machine can reach that address, then ask the service what it is doing with "${DEFAULT_SSH_RUNTIME_PATH} service status". Its log is in "journalctl --user -u mangostudio-runtime" on Linux, or "log show --predicate 'process == \\"mangostudio-runtime\\"' --last 1h" on macOS.`,
      'stderr'
    );
    return 'no-dial-in';
  }
  stream.log(`"${body.ssh.host}" is connected.`);
  return 'connected';
}

/**
 * The error for a bootstrap step that exited non-zero. Its message is the
 * operator's sentence from 013's classifier, which embeds the command's output
 * and goes to the hub log; the run's line is built from `remote` instead (see
 * {@link failureLineFor}), so an auth refusal, an unverified host key and a
 * missing binary each say what to do without the output reaching the stream.
 */
function sshStepFailure(
  step: string,
  config: SshEnvironmentConfig,
  result: RuntimeCommandResult
): RemoteStepError {
  const stderr = result.stderr.trim();
  const reason = classifySshFailure({ stderr, exitCode: result.exitCode });
  const described = describeSshFailure(reason, config, stderr || result.stdout.trim());
  return new RemoteStepError(step, `${step} failed: ${described}`, remoteOutputOf(result));
}

async function waitForRuntimeDialIn(
  manager: RuntimeConnectionManager,
  userId: string,
  environmentId: string,
  signal: AbortSignal,
  timeoutMs = DIAL_IN_TIMEOUT_MS
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    signal.throwIfAborted();
    if (manager.getStatus(userId, environmentId).state === 'connected') return true;
    await Bun.sleep(500);
  }
  return false;
}

/**
 * Turns byte counts into install-console log lines, throttled to every 5%.
 *
 * Shared by both push transports on purpose: a ~95 MB transfer that reports
 * nothing is indistinguishable from a hang, and WSL — where the bytes cross a
 * 9P share into a cold distribution — is the slower of the two, not the one
 * that can afford to be a spinner.
 */
function transferProgressPublisher(stream: RunLog): (written: number, total: number) => void {
  let lastPct = -1;
  return (written, total) => {
    if (total <= 0) return;
    const pct = Math.min(100, Math.floor((written / total) * 100));
    if (pct === lastPct || pct % 5 !== 0) return;
    lastPct = pct;
    stream.log(`Transferred ${pct}% (${written}/${total} bytes)`, 'stdout');
  };
}

function resolveSetupAllow(body: RuntimeSetupBody): RuntimeCapabilityAllow {
  if (body.profile !== 'custom') {
    return RUNTIME_CONSENT_PRESETS[body.profile];
  }
  return body.allow;
}

/**
 * The `setup` invocation to run over ssh for a consent submission. Exported
 * as a pure function so its shape is testable without spawning ssh.
 *
 * `binaryPath` is the environment's own resolved runtime path
 * ({@link sshRuntimePath}), not the managed slot: an environment pointed at a
 * custom `remoteRuntimePath` gets no push actions, so `setup` is the only thing
 * its card offers — running the managed-slot binary there would invoke
 * something that need not exist. The slot whose consent is written stays
 * `remote` either way; that is where the SSH transport reads it from.
 *
 * `custom` is not a `--profile` value the CLI accepts — `setup` requires a
 * base preset whenever `--yes` is set (`crates/mangostudio-runtime/src/cli.rs`), so
 * `custom` sends the narrowest preset (`none`) and lets `--allow` override
 * every key explicitly; the CLI derives the `custom` name itself from the
 * resulting non-preset allow set.
 */
export function buildSetupCommand(
  body: RuntimeSetupBody,
  allow: RuntimeCapabilityAllow,
  binaryPath: string = DEFAULT_SSH_RUNTIME_PATH
): { readonly script: string; readonly args: readonly string[] } {
  if (body.profile === 'custom') {
    return {
      script: `${RESOLVE_RUNTIME_PATH}exec "$p" setup --slot remote --profile none --allow "$2" --yes --json`,
      args: [
        binaryPath,
        RUNTIME_CAPABILITY_KEYS.map((key) => `${key}=${allow[key] ? 'true' : 'false'}`).join(','),
      ],
    };
  }

  return {
    script: `${RESOLVE_RUNTIME_PATH}exec "$p" setup --slot remote --profile "$2" --yes --json`,
    args: [binaryPath, body.profile],
  };
}

/** The hub's cache directory for one version — the one documented location. */
function runtimeCacheDir(version: string): string {
  return join(getHomeMangoDir(), RUNTIME_CACHE_DIR_NAME, version);
}

/**
 * The runtime this hub would install for an environment, and whether a verified
 * copy is already staged.
 *
 * Only for transports the hub installs to. A dial-in machine gets copyable
 * commands instead: staging bytes on the hub would not move them any closer to
 * a machine the hub cannot reach.
 *
 * Prefers `platformId` over `platform`-`arch` because it is the exact release
 * identity, libc variant included — `linux-x64` and `linux-x64-musl` are
 * different assets, and only one of them exists on the release.
 *
 * The `platform`-`arch` fallback is refused outright for Linux: libc is not
 * derivable from either field, so a peer that predates `platformId` (or a
 * probe that could not resolve one) would silently guess the glibc asset for
 * what might be a musl machine and stage — or name as "the matching
 * runtime" — a binary that will not run there. darwin and win32 have no such
 * ambiguity, so they keep the fallback.
 */
function stagedRuntimeAssetFor(
  transportKind: EnvironmentTransportKind,
  health: RuntimeHealthReport | null,
  options: { readonly fromArchive?: boolean; readonly pinnedDigest?: string } = {}
): RuntimeStagedAsset | undefined {
  if (transportKind !== 'wsl' && transportKind !== 'ssh') return undefined;

  const platformHint =
    health?.platformId ??
    (health?.platform && health.platform !== 'linux' && health.arch
      ? `${health.platform}-${health.arch}`
      : undefined);

  return stagedRuntimeAsset({
    version: getVersion(),
    platformHint,
    cacheDir: runtimeCacheDir,
    present: false,
    fromArchive: options.fromArchive,
    pinnedDigest: options.pinnedDigest,
  });
}

/**
 * {@link stagedRuntimeAssetFor} plus the one question only the disk answers.
 *
 * Checks the raw asset first — what a download prefers — and falls back to the
 * platform archive: a release that publishes no raw runtime for this platform
 * caches the archive instead, and reporting the raw path would claim bytes
 * that were never written while the archive a download actually verified goes
 * unmentioned.
 */
async function resolveStagedRuntime(
  transportKind: EnvironmentTransportKind,
  health: RuntimeHealthReport | null
): Promise<RuntimeStagedAsset | undefined> {
  const raw = stagedRuntimeAssetFor(transportKind, health);
  if (!raw) return undefined;

  if (await pathExists(raw.path)) {
    return withPinnedVerify(transportKind, health, raw, {});
  }

  const archive = stagedRuntimeAssetFor(transportKind, health, { fromArchive: true });
  if (archive && (await pathExists(archive.path))) {
    return withPinnedVerify(transportKind, health, archive, { fromArchive: true });
  }

  return { ...raw, present: false };
}

/**
 * Rebuilds a staged asset's verify command from the digest recorded next to it
 * at download time, when one was recorded. A hub upgraded from before that
 * sidecar existed has cached files with none; the tag-based command it built
 * without a digest is what still runs for those.
 */
async function withPinnedVerify(
  transportKind: EnvironmentTransportKind,
  health: RuntimeHealthReport | null,
  base: RuntimeStagedAsset,
  options: { readonly fromArchive?: boolean }
): Promise<RuntimeStagedAsset> {
  const pinnedDigest = await readPinnedDigest(base.path);
  if (!pinnedDigest) return { ...base, present: true };
  const pinned = stagedRuntimeAssetFor(transportKind, health, { ...options, pinnedDigest });
  return { ...(pinned ?? base), present: true };
}

/** The digest recorded beside a cached asset, when one is recorded and readable. */
function readPinnedDigest(assetPath: string): Promise<string | undefined> {
  return readFile(runtimeDigestSidecarPath(assetPath), 'utf8').then(
    pinnedRuntimeDigest,
    () => undefined
  );
}

function pathExists(path: string): Promise<boolean> {
  return access(path).then(
    () => true,
    () => false
  );
}

async function readSlotBytes(
  record: EnvironmentRecord,
  provisioner: WslProvisioner,
  commandRunner: (config: SshEnvironmentConfig) => RuntimeCommandRunner
): Promise<number | null> {
  if (record.transportKind === 'ssh') {
    const config = environmentConfigFor('ssh', record.config);
    const runner = commandRunner(config);
    const result = await runner(runtimeSlotBytesScript('remote'), { timeoutMs: 15_000 });
    if (result.exitCode !== 0) return null;
    const parsed = Number.parseInt(result.stdout.trim(), 10);
    return Number.isFinite(parsed) ? parsed : null;
  }

  if (record.transportKind === 'wsl') {
    return provisioner.slotBytes(environmentConfigFor('wsl', record.config).distro);
  }

  return null;
}
