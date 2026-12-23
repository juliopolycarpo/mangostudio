/**
 * What the connection manager and the transports it dials through share.
 *
 * A leaf on purpose: the manager imports every connector, so a connector that
 * imported these types from the manager would close a cycle, and the
 * circular-dependency gate flags that pairing even when the import is type-only.
 */

import { RemoteError, RESERVED_ERROR_CODES } from '@mangostudio/protocol';
import type {
  ContainerFailureReason,
  EnvironmentTransportKind,
  SshFailureReason,
} from '@mangostudio/shared/environments';
import { narrowRuntimeErrorCode } from '@mangostudio/shared/runtime-contract';

import { RuntimeClient } from './runtime-client';
import type { SpawnedRuntimeConnection } from './spawn-runtime-child';

export interface RuntimeEnvironmentDefinition {
  readonly id: string;
  readonly userId: string;
  readonly name: string;
  readonly transportKind: EnvironmentTransportKind;
  readonly config: unknown;
  readonly enabled: boolean;
}

/**
 * Why a connection is being closed. Transports that can say so on the wire —
 * a WebSocket close code, say — turn this into something the peer can act on:
 * a superseded runtime must not redial into a loop, and a released one should.
 */
export type RuntimeConnectionCloseReason = 'released' | 'superseded';

export interface ManagedRuntimeConnection {
  readonly client: RuntimeClient;
  /**
   * True only for a Local connection the single-user-host connector proved is
   * bound to one MangoStudio account (see `createLocalRuntimeConnector`).
   * Absent for every other transport, and for a Local connection opened before
   * a real user was known (the `local` stand-in) or after a second account
   * showed up and the process fell back to unproven isolation.
   */
  readonly identityAttested?: boolean;
  /** Resolves once the runtime is released — for a spawned child, once it has exited. */
  close(reason?: RuntimeConnectionCloseReason): void | Promise<void>;
}

/**
 * The part of an environment a connector dials with. `userId` is the owner;
 * `hub.workspace.authorize` answers for this user only.
 */
export type RuntimeDialTarget = Pick<RuntimeEnvironmentDefinition, 'id' | 'userId' | 'config'>;

/**
 * Something about an attempt the card has to name.
 *
 * `pulling` is a step long enough that showing `connecting` for minutes would
 * read as a hub that has stopped answering. `offline-cache` is not a step at
 * all: it says the runtime came from this hub's cache because the release could
 * not be reached, which is the one thing about a successful launch worth
 * saying. Only container and WSL launches raise either.
 *
 * `handshaking` is the wait for a spawned child's hello: the process exists and
 * the handshake budget is counting. Every launch that spawns a child raises it
 * (Local, `stdio`, `wsl`, `ssh`, `container`), so a slow cold start reads as a
 * named step instead of an unexplained `connecting`.
 */
export type RuntimeConnectPhase = 'pulling' | 'offline-cache' | 'handshaking';

/**
 * What an attempt hands its connector besides the definition.
 *
 * `signal` is aborted when the attempt is released — a disconnect, a delete, or
 * shutdown — and exists for the steps that can outlive the request that started
 * them: an image pull and a WSL provision both move gigabytes. Only the pull is
 * also the reason `RuntimeConnectionManager.connectInteractive` stops
 * waiting — a WSL provision is not the phase that wakes it, so that connect
 * still waits it out; see `connectWslRuntime`. Every connector that
 * spawns a process — Local, `stdio`, `wsl`, `ssh` and `container` — threads
 * `signal` into `spawnRuntimeChild`, which terminates the child the moment it
 * fires instead of waiting out its own handshake timeout; `http` threads it
 * into its WebSocket dial and handshake, which close the socket the same way.
 * A connector that neither watches the signal nor spawns anything is bounded
 * by the manager instead; see `CONNECT_DEADLINE_MS`.
 */
export interface RuntimeConnectContext {
  readonly report: (phase: RuntimeConnectPhase) => void;
  readonly signal: AbortSignal;
  /**
   * Made where the manager was asked to connect, before any await, so its
   * stack still names the caller. Only read for diagnostics.
   */
  readonly requestedBy?: Error;
}

/**
 * The managed connection over a runtime child that completed its handshake.
 *
 * `onUnavailable` is wired here as well as to the spawn's `onClosed`, on purpose,
 * and the manager's handler is idempotent, so a child that dies mid-request
 * reporting through both costs nothing. Neither covers the other: the pipe
 * closing catches a death with no request in flight, and a request failing
 * catches a child that answers but is gone.
 *
 * @example
 * return spawnedConnection(await spawnRuntimeChild(options), onUnavailable, definition.id);
 */
export function spawnedConnection(
  connection: SpawnedRuntimeConnection,
  onUnavailable: () => void,
  environmentId: string
): ManagedRuntimeConnection {
  return {
    client: new RuntimeClient(connection.hub, onUnavailable, environmentId),
    close: () => connection.close(),
  };
}

/** A classified launch failure, under the details key the environment card reads for its transport. */
export type LaunchFailureReason =
  | { readonly sshFailureReason: SshFailureReason }
  | { readonly containerFailureReason: ContainerFailureReason };

/**
 * A launch failure with its classified reason attached, keeping whatever typed
 * code the launch produced. `PROTOCOL_MISMATCH` in particular has to survive:
 * the manager latches on it, and a runtime too old to speak this protocol is not
 * fixed by retrying. An `unknown` reason adds nothing to an error already typed.
 *
 * @example
 * launchFailureWithReason(new Error('exit 255'), { sshFailureReason: 'unreachable' });
 * // RemoteError UNAVAILABLE, details: { sshFailureReason: 'unreachable' }
 */
export function launchFailureWithReason(error: unknown, reason: LaunchFailureReason): RemoteError {
  const typed = error instanceof RemoteError ? error : undefined;
  if (typed && Object.values(reason).every((value) => value === 'unknown')) return typed;
  const code = typed ? narrowRuntimeErrorCode(typed.code) : RESERVED_ERROR_CODES.UNAVAILABLE;
  const message = error instanceof Error ? error.message : String(error);
  return new RemoteError(code, message, { ...typed?.details, ...reason });
}
