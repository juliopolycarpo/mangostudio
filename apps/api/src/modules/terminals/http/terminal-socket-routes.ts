/**
 * `/api/terminal/:id` — the browser-facing socket for one live terminal
 * session.
 *
 * Authentication and Origin checking are the same as `/api/ws` (see
 * `browser-socket-handshake.ts`); ownership, single-viewer takeover, and the
 * runtime relay are this route's own. Flow control on the way out lives in
 * `terminal-socket-relay.ts`, a pure module this route only wires up to a
 * real socket.
 */

import type { RuntimeTerminalOutputEvent } from '@mangostudio/shared/runtime-contract';
import {
  chunkTerminalBytes,
  decodeTerminalClientMessage,
  encodeTerminalServerMessage,
  TERMINAL_CHUNK_MAX_BYTES,
  TERMINAL_SOCKET_CLOSE_CODES,
  TERMINAL_SOCKET_MAX_PENDING_MESSAGES,
  type TerminalClientMessage,
  type TerminalExit,
} from '@mangostudio/shared/terminal';
import { Elysia, t } from 'elysia';

import { sessionConnections } from '../../../auth';
import { createDiagnosticLogger } from '../../../lib/logger';
import {
  type BrowserSocketRejection,
  createBrowserSocketHandshake,
} from '../../../plugins/browser-socket-handshake';
import type { BrowserSession } from '../../../plugins/session-connections';
import {
  type TerminalSessionService,
  terminalSessionService,
  type TerminalSessionViewer,
} from '../application/terminal-session-service';
import {
  createTerminalSocketRelay,
  type TerminalSocketRelay,
} from '../application/terminal-socket-relay';
import type { TerminalRuntimeClient } from '../domain/terminal-runtime-client';
import { classifyWriteRefusal, isSafeToRetryWrite } from '../domain/terminal-write-refusal';

const logger = createDiagnosticLogger('terminals-ws');

/** Standard "malformed frame" WS close code. */
const PROTOCOL_ERROR_CLOSE_CODE = 1003;

type TerminalInputMessage = Extract<TerminalClientMessage, { type: 'data' | 'resize' }>;

/** An input frame in `inputChain`. */
interface QueuedInput {
  readonly message: TerminalInputMessage;
  readonly generation: number;
  /** False once its turn has come. */
  waiting: boolean;
}

interface TerminalSocketState {
  session: BrowserSession | null;
  releaseSession: (() => void) | null;
  rejection: BrowserSocketRejection;
  sessionId: string;
  client: TerminalRuntimeClient | null;
  relay: TerminalSocketRelay | null;
  viewer: TerminalSessionViewer | null;
  /** First login replay bytes the browser still needs to acknowledge. */
  loginReplayRemaining: number | null;
  unsubscribeOutput: (() => void) | null;
  socketClosed: boolean;
  /** Serializes `data` and `resize` so what the user typed cannot reorder. */
  inputChain: Promise<void>;
  /** Input frames whose handler has not finished, bounded by the shared cap. */
  pendingInputCount: number;
  /** When the input frame now at the runtime was sent there; null while none is. */
  inputSentAt: number | null;
  /** Raised to drop the `data` frames still waiting in `inputChain`. */
  inputGeneration: number;
  /** Acknowledged bytes not yet passed on; frames that arrive during a request add up here. */
  unsentAckBytes: number;
  ackInFlight: boolean;
}

interface TerminalSocket {
  params: { id: string };
  close(code?: number, reason?: string): unknown;
  raw: {
    send(message: Uint8Array, compress?: boolean): number;
    getBufferedAmount(): number;
    close(code?: number, reason?: string): void;
  };
  /**
   * Elysia flattens derived values onto the socket context rather than
   * nesting them under `data`, which now carries the route's own wiring.
   */
  terminalSocket: TerminalSocketState;
}

export interface TerminalSocketRouteDependencies {
  readonly service?: TerminalSessionService;
  readonly createRelay?: typeof createTerminalSocketRelay;
  readonly resolveSession?: (headers: Headers) => Promise<BrowserSession | null>;
  readonly allowedOrigins?: readonly string[];
  /** Pause before the one retry of a transiently refused write; tests shorten it. */
  readonly writeRetryDelayMs?: number;
  /** How long a write goes unanswered before Ctrl+C may overtake it; tests shorten it. */
  readonly blockedInputMs?: number;
}

/** Long enough for a stalled consent read to clear, short enough to stay under typing latency. */
const DEFAULT_WRITE_RETRY_DELAY_MS = 250;

/**
 * A program that reads its input answers a write in milliseconds, a slow remote link in some
 * hundred. Past this, the write waits for a program that is not reading.
 */
const DEFAULT_BLOCKED_INPUT_MS = 1_000;

/** What Ctrl+C sends. */
const INTERRUPT_BYTE = 0x03;

function isInterrupt(message: TerminalInputMessage): boolean {
  return message.type === 'data' && message.data.length === 1 && message.data[0] === INTERRUPT_BYTE;
}

function toClientBytes(message: string | Buffer): Uint8Array | null {
  // The client never sends a text frame; one arriving is a protocol error.
  if (typeof message === 'string') return null;
  return new Uint8Array(message.buffer, message.byteOffset, message.byteLength);
}

export function createTerminalSocketRoutes(dependencies: TerminalSocketRouteDependencies = {}) {
  const service = dependencies.service ?? terminalSessionService;
  const writeRetryDelayMs = dependencies.writeRetryDelayMs ?? DEFAULT_WRITE_RETRY_DELAY_MS;
  const blockedInputMs = dependencies.blockedInputMs ?? DEFAULT_BLOCKED_INPUT_MS;
  const resolveHandshake = createBrowserSocketHandshake({
    resolveSession: dependencies.resolveSession,
    allowedOrigins: dependencies.allowedOrigins,
    onSessionResolutionError: (error) => {
      logger.error('session_resolution_failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    },
  });

  /**
   * Quiesces the runtime stream, attaches, replays scrollback, and wires the
   * live relay for one socket — in that order, because it is the order that
   * makes every frame either scrollback or newer than it.
   */
  async function attach(
    socket: TerminalSocket,
    state: TerminalSocketState,
    userId: string
  ): Promise<void> {
    const found = service.getForAttach(userId, state.sessionId);
    if (!found) {
      socket.close(TERMINAL_SOCKET_CLOSE_CODES.NOT_FOUND, 'Not found');
      return;
    }
    const { client } = found;

    const relay = (dependencies.createRelay ?? createTerminalSocketRelay)({
      send: (frame) => socket.raw.send(frame, false),
      getBufferedAmount: () => socket.raw.getBufferedAmount(),
      close: (code, reason) => socket.raw.close(code, reason),
      buildOverflowNotice: (bytes) =>
        encodeTerminalServerMessage({ type: 'notice', notice: { kind: 'queue_overflow', bytes } }),
    });
    state.relay = relay;

    /**
     * Reports the recorded exit after any replay and closes once the relay drains.
     */
    const sendExit = (exit: TerminalExit): void => {
      relay.push(encodeTerminalServerMessage({ type: 'exit', exit }));
      relay.closeAfterDrain(TERMINAL_SOCKET_CLOSE_CODES.GONE, 'Session exited');
    };
    const viewer: TerminalSessionViewer = {
      pushNotice: (notice) => relay.push(encodeTerminalServerMessage({ type: 'notice', notice })),
      endWithExit: sendExit,
      close: (code, reason) => {
        if (code === TERMINAL_SOCKET_CLOSE_CODES.REPLACED) {
          socket.raw.close(code, reason);
        } else {
          relay.closeAfterDrain(code, reason);
        }
      },
    };
    const claim = service.attachViewer(state.sessionId, viewer);
    if (!claim) {
      socket.close(TERMINAL_SOCKET_CLOSE_CODES.REPLACED, 'First login viewer is receiving output');
      return;
    }
    state.viewer = viewer;
    state.client = client;
    claim.replaced?.close(TERMINAL_SOCKET_CLOSE_CODES.REPLACED, 'Replaced by a new viewer');

    // Quiesce the stream before attaching. A predecessor may still be attached
    // on the runtime — a takeover, or a closed socket whose `terminal.detach`
    // is still in flight — and its frames are already in the scrollback this
    // attach is about to snapshot. Frames the port delivers in the same read as
    // this response are dispatched before the continuation below resumes, so
    // there is no way to tell them apart after the fact; having the runtime
    // stop emitting first is what makes everything that arrives from here on
    // unambiguously newer than the snapshot.
    try {
      await client.terminal.detach({ sessionId: state.sessionId });
    } catch {
      // The session is gone on the runtime, or the connection is: the attach
      // below fails with the same cause and closes the socket for it.
    }

    /**
     * Whether this socket may still speak for the session after an await.
     * Answers false once the browser hung up or a takeover replaced this
     * viewer, and closes a socket that only lost the session — a successor's
     * `replaced.close()` normally does that, but it cannot if the loss came
     * from anywhere else, and an open socket with no relay wiring is one the
     * browser waits on forever.
     */
    const stillCurrent = (): boolean => {
      if (state.socketClosed) return false;
      if (service.isCurrentViewer(state.sessionId, viewer)) return true;
      socket.close(TERMINAL_SOCKET_CLOSE_CODES.REPLACED, 'Replaced by a new viewer');
      return false;
    };

    // A takeover during that round trip must stop this socket here: attaching
    // after the successor did would re-snapshot its scrollback and hand it a
    // duplicate of everything in between. Viewer identity is what answers that,
    // rather than `socketClosed` alone — the handoff is recorded synchronously,
    // so this holds however the runtime schedules the replaced socket's `close`.
    if (!stillCurrent()) {
      service.detachViewer(state.sessionId, viewer);
      return;
    }

    // Subscribed before the request, because the runtime starts emitting the
    // moment its `attach()` runs and the topic has no buffer of its own.
    // Frames wait in `queued` until the scrollback has been replayed, so live
    // output cannot overtake the replay it continues. Nothing is acknowledged
    // while they wait, so the runtime's in-flight window bounds the queue.
    type OutputBeforeExit = Exclude<RuntimeTerminalOutputEvent, { kind: 'exit' }>;
    let queued: OutputBeforeExit[] | null = [];
    let replayExit: TerminalExit | undefined;
    const handleOutput = (event: OutputBeforeExit): void => {
      if (state.socketClosed) return;
      switch (event.kind) {
        case 'data':
          relay.push(
            encodeTerminalServerMessage({ type: 'data', data: Buffer.from(event.data, 'base64') })
          );
          return;
        case 'dropped':
          relay.push(
            encodeTerminalServerMessage({
              type: 'notice',
              notice: { kind: 'dropped', bytes: event.bytes },
            })
          );
      }
    };
    state.unsubscribeOutput = client.terminal.onOutput(state.sessionId, (event) => {
      if (state.socketClosed) return;
      if (event.kind === 'exit') {
        const exit = {
          exitCode: event.exitCode,
          signal: event.signal,
          ...(event.reason ? { reason: event.reason } : {}),
        };
        service.recordExit(state.sessionId, exit);
        if (queued) replayExit = exit;
        else sendExit(exit);
        return;
      }
      if (queued) {
        queued.push(event);
        return;
      }
      handleOutput(event);
    });

    let attachResult: Awaited<ReturnType<TerminalRuntimeClient['terminal']['attach']>>;
    try {
      attachResult = await client.terminal.attach({ sessionId: state.sessionId });
    } catch (error) {
      logger.warn('attach_failed', {
        sessionId: state.sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
      teardown(state);
      service.detachViewer(state.sessionId, viewer);
      socket.close(TERMINAL_SOCKET_CLOSE_CODES.GONE, 'Session unavailable');
      return;
    }

    if (!stillCurrent()) {
      // The browser hung up, or a takeover replaced this viewer, while
      // attach() was in flight. Viewer identity is checked alongside the close
      // flag for the same reason it is above: the two coincide only because
      // Bun dispatches a server-initiated close synchronously, and relying on
      // that would let a stale socket replay a snapshot the successor already
      // took. Only detach the runtime if this was still the current viewer: a
      // takeover already moved that job onto the successor, and detaching here
      // would stop its stream instead.
      teardown(state);
      const wasCurrent = service.detachViewer(state.sessionId, viewer);
      if (wasCurrent) {
        void client.terminal.detach({ sessionId: state.sessionId }).catch(() => undefined);
      }
      return;
    }

    // A failed replay send can synchronously close the socket. Preserve any
    // known exit before writing so detach leaves the exited session in place.
    if (attachResult.status === 'exited') {
      replayExit = { exitCode: attachResult.exitCode, signal: attachResult.signal };
      service.recordExit(state.sessionId, replayExit);
    }

    const scrollback = Buffer.from(attachResult.scrollback, 'base64');
    // Not on a first attach: a shell may be waiting for the answer to what it asked at startup.
    if (claim.alreadyRendered && scrollback.length > 0) {
      relay.push(
        encodeTerminalServerMessage({ type: 'replay', replay: { bytes: scrollback.length } })
      );
    }
    for (const chunk of chunkTerminalBytes(scrollback, TERMINAL_CHUNK_MAX_BYTES)) {
      relay.push(encodeTerminalServerMessage({ type: 'data', data: chunk }));
    }

    if (claim.firstLoginAttach) {
      if (scrollback.length > 0) {
        state.loginReplayRemaining = scrollback.length;
      } else {
        service.completeFirstLoginAttach(state.sessionId, viewer);
      }
    }

    const replayed = queued;
    queued = null;
    for (const event of replayed) handleOutput(event);
    if (replayExit) {
      teardown(state);
      sendExit(replayExit);
    }
  }

  function teardown(state: TerminalSocketState): void {
    state.unsubscribeOutput?.();
    state.unsubscribeOutput = null;
  }

  /**
   * Delivers one `data` frame, then tells the browser when the runtime refused
   * it. Runs inside the socket's serialized input chain, so the single retry
   * of a transient refusal holds every later frame behind it and input cannot
   * reorder. The failure is reported to the browser, not only logged:
   * keystrokes that vanish with no feedback look like a live shell that ignores
   * the user.
   */
  async function writeInput(
    state: TerminalSocketState,
    client: TerminalRuntimeClient,
    data: string
  ): Promise<void> {
    const write = () => client.terminal.write({ sessionId: state.sessionId, data });
    try {
      try {
        await write();
      } catch (error) {
        if (!isSafeToRetryWrite(error) || state.socketClosed) throw error;
        await Bun.sleep(writeRetryDelayMs);
        if (state.socketClosed) return;
        await write();
      }
      service.touchActivity(state.sessionId);
    } catch (error) {
      if (state.socketClosed) return;
      const refusal = classifyWriteRefusal(error);
      logger.warn('client_frame_failed', {
        sessionId: state.sessionId,
        type: 'data',
        code: refusal.code,
        error: error instanceof Error ? error.message : String(error),
      });
      state.relay?.push(encodeTerminalServerMessage({ type: 'error', error: refusal }));
      // Revoked consent ends the shell; closing after the frame drains lets the
      // browser read why before the socket goes.
      if (refusal.code === 'consent_revoked') {
        state.relay?.closeAfterDrain(TERMINAL_SOCKET_CLOSE_CODES.GONE, 'Shell access revoked');
      }
    }
  }

  /**
   * Handles one frame. Only input waits its turn: a program that does not read its input holds a
   * write open for as long as it likes, and the output it prints meanwhile still has to be
   * acknowledged and the browser's heartbeat answered.
   */
  function handleClientMessage(
    socket: TerminalSocket,
    client: TerminalRuntimeClient,
    message: TerminalClientMessage
  ): void {
    const state = socket.terminalSocket;
    switch (message.type) {
      case 'ping':
        state.relay?.push(encodeTerminalServerMessage({ type: 'pong' }));
        return;
      case 'ack':
        acknowledge(state, client, message.bytes);
        return;
      case 'data':
      case 'resize':
        break;
    }

    // Admitted before it is enqueued: each frame costs a round trip to the runtime, so a client
    // that sends faster than the runtime answers would otherwise grow this chain, and retain its
    // bytes, without bound. `/api/ws` bounds its own chain the same way.
    if (state.pendingInputCount >= TERMINAL_SOCKET_MAX_PENDING_MESSAGES) {
      socket.close(TERMINAL_SOCKET_CLOSE_CODES.RATE_LIMITED, 'Message queue limit exceeded');
      return;
    }
    state.pendingInputCount += 1;

    const frame: QueuedInput = { message, generation: state.inputGeneration, waiting: true };
    state.inputChain = state.inputChain.then(async () => {
      const dropped = message.type === 'data' && frame.generation !== state.inputGeneration;
      frame.waiting = false;
      try {
        // A frame still queued when a takeover closes this socket must not reach the runtime.
        if (state.socketClosed || dropped) return;
        state.inputSentAt = performance.now();
        await sendInput(state, client, message);
      } finally {
        state.inputSentAt = null;
        state.pendingInputCount -= 1;
      }
    });
    if (isInterrupt(message)) void overtakeBlockedInput(state, client, frame);
  }

  /**
   * Lets a queued Ctrl+C past input the program is not reading. The rest of the paste is dropped,
   * as a terminal does with unread input on Ctrl+C; the runtime drops the part it already has.
   */
  async function overtakeBlockedInput(
    state: TerminalSocketState,
    client: TerminalRuntimeClient,
    interrupt: QueuedInput
  ): Promise<void> {
    while (
      interrupt.waiting &&
      !state.socketClosed &&
      interrupt.generation === state.inputGeneration
    ) {
      const unansweredMs = state.inputSentAt === null ? 0 : performance.now() - state.inputSentAt;
      if (unansweredMs >= blockedInputMs) {
        state.inputGeneration += 1;
        state.pendingInputCount += 1;
        await sendInput(state, client, interrupt.message);
        state.pendingInputCount -= 1;
        return;
      }
      await Bun.sleep(blockedInputMs - unansweredMs);
    }
  }

  /** Sends one input frame to the runtime; a failure is reported or logged, never thrown. */
  async function sendInput(
    state: TerminalSocketState,
    client: TerminalRuntimeClient,
    message: TerminalInputMessage
  ): Promise<void> {
    if (message.type === 'data') {
      service.recordRendered(state.sessionId);
      await writeInput(state, client, Buffer.from(message.data).toString('base64'));
      return;
    }
    const { cols, rows } = message;
    try {
      await client.terminal.resize({ sessionId: state.sessionId, cols, rows });
      service.recordResize(state.sessionId, cols, rows);
    } catch (error) {
      logFrameFailure(state, 'resize', error);
    }
  }

  function acknowledge(
    state: TerminalSocketState,
    client: TerminalRuntimeClient,
    bytes: number
  ): void {
    service.recordRendered(state.sessionId);
    if (state.loginReplayRemaining !== null && state.viewer) {
      state.loginReplayRemaining -= bytes;
      if (state.loginReplayRemaining <= 0) {
        state.loginReplayRemaining = null;
        service.completeFirstLoginAttach(state.sessionId, state.viewer);
      }
    }
    state.unsentAckBytes += bytes;
    if (!state.ackInFlight) void relayAcks(state, client);
  }

  /** Passes acknowledged bytes on, one request at a time, so a flood of acks holds no memory. */
  async function relayAcks(
    state: TerminalSocketState,
    client: TerminalRuntimeClient
  ): Promise<void> {
    state.ackInFlight = true;
    try {
      while (state.unsentAckBytes > 0 && !state.socketClosed) {
        const bytes = state.unsentAckBytes;
        state.unsentAckBytes = 0;
        await client.terminal.ack({ sessionId: state.sessionId, bytes });
      }
    } catch (error) {
      logFrameFailure(state, 'ack', error);
    } finally {
      state.ackInFlight = false;
    }
  }

  function logFrameFailure(
    state: TerminalSocketState,
    type: TerminalClientMessage['type'],
    error: unknown
  ): void {
    logger.warn('client_frame_failed', {
      sessionId: state.sessionId,
      type,
      error: error instanceof Error ? error.message : String(error),
    });
  }

  return new Elysia({ name: 'terminal-socket-routes' })
    .derive(async ({ request }) => {
      const { session, rejection } = await resolveHandshake(request.headers);
      return {
        terminalSocket: {
          session,
          releaseSession: null,
          rejection,
          sessionId: '',
          client: null,
          relay: null,
          viewer: null,
          loginReplayRemaining: null,
          unsubscribeOutput: null,
          socketClosed: false,
          inputChain: Promise.resolve(),
          pendingInputCount: 0,
          inputSentAt: null,
          inputGeneration: 0,
          unsentAckBytes: 0,
          ackInFlight: false,
        } satisfies TerminalSocketState,
      };
    })
    .ws('/terminal/:id', {
      params: t.Object({ id: t.String({ minLength: 1 }) }),
      open(rawSocket) {
        const socket = rawSocket as unknown as TerminalSocket;
        const state = socket.terminalSocket;
        state.sessionId = socket.params.id;

        if (state.rejection === 'forbidden') {
          socket.close(TERMINAL_SOCKET_CLOSE_CODES.FORBIDDEN, 'Forbidden');
          return;
        }
        if (state.rejection === 'internal') {
          socket.close(TERMINAL_SOCKET_CLOSE_CODES.INTERNAL_ERROR, 'Internal error');
          return;
        }
        if (state.rejection === 'unauthorized' || !state.session) {
          socket.close(TERMINAL_SOCKET_CLOSE_CODES.UNAUTHORIZED, 'Unauthorized');
          return;
        }

        // Marked closed before the close itself, so no frame already queued
        // reaches the shell. The shell stays: it belongs to the user, who can
        // attach to it again after signing in.
        state.releaseSession = sessionConnections.track(state.session, () => {
          state.socketClosed = true;
          socket.close(TERMINAL_SOCKET_CLOSE_CODES.UNAUTHORIZED, 'Session ended');
        });
        if (state.socketClosed) return;

        void attach(socket, state, state.session.userId);
      },
      message(rawSocket, rawMessage) {
        const socket = rawSocket as unknown as TerminalSocket;
        const state = socket.terminalSocket;
        if (state.socketClosed) return;

        const bytes = toClientBytes(rawMessage as string | Buffer);
        if (!bytes) {
          socket.close(PROTOCOL_ERROR_CLOSE_CODE, 'Malformed frame');
          return;
        }

        // Nothing to relay to until `attach` has claimed the session.
        if (!state.client) return;
        let message: TerminalClientMessage;
        try {
          message = decodeTerminalClientMessage(bytes);
        } catch (error) {
          logger.warn('malformed_client_frame', {
            sessionId: state.sessionId,
            error: error instanceof Error ? error.message : String(error),
          });
          socket.close(PROTOCOL_ERROR_CLOSE_CODE, 'Malformed frame');
          return;
        }
        handleClientMessage(socket, state.client, message);
      },
      drain(rawSocket) {
        const socket = rawSocket as unknown as TerminalSocket;
        socket.terminalSocket.relay?.drain();
      },
      close(rawSocket) {
        const socket = rawSocket as unknown as TerminalSocket;
        const state = socket.terminalSocket;
        state.socketClosed = true;
        state.releaseSession?.();
        teardown(state);
        // Only the viewer that still holds the session detaches it on the
        // runtime. A socket closed with REPLACED reaches here after its
        // successor attached; sending `terminal.detach` then would silence
        // the new viewer's stream.
        const wasCurrent = state.viewer
          ? service.detachViewer(state.sessionId, state.viewer)
          : false;
        const client = state.client;
        if (wasCurrent && client && state.sessionId) {
          void client.terminal.detach({ sessionId: state.sessionId }).catch(() => undefined);
        }
      },
    });
}

export const terminalSocketRoutes = createTerminalSocketRoutes();
