import { ERROR_CODES, type ErrorCode } from '@mangostudio/shared/errors';
import {
  ACTIVITY_TOPIC,
  CHAT_ACTIVITY_TOPIC,
  CHATS_TOPIC,
  ENVIRONMENTS_TOPIC,
  EXTERNAL_AGENTS_TOPIC,
  HUB_WEBSOCKET_BACKPRESSURE_LIMIT_BYTES,
  HUB_WEBSOCKET_MAX_PAYLOAD_BYTES,
  MAX_REALTIME_ACTIVE_TOPICS,
  parseGitTopic,
  parseRepoTopic,
  REALTIME_CLOSE_CODES,
  REALTIME_IDLE_TIMEOUT_SECONDS,
  type RealtimeClientMessage,
  RealtimeClientMessageSchema,
  type RealtimeErrorMessage,
  type RealtimeInvalidateEvent,
  RealtimeServerMessageSchema,
  SETTINGS_TOPIC,
} from '@mangostudio/shared/realtime';
import { Elysia } from 'elysia';
import Value from 'typebox/value';

import { sessionConnections } from '../../../auth';
import { getDb } from '../../../db/database';
import { createDiagnosticLogger } from '../../../lib/logger';
import {
  type BrowserSocketRejection,
  createBrowserSocketHandshake,
} from '../../../plugins/browser-socket-handshake';
import type { BrowserSession } from '../../../plugins/session-connections';
import { getRealtimeBus, type RealtimeBus } from '../../../services/realtime/realtime-bus';
import { assertChatOwnership, ChatNotFoundError } from '../../chats/domain/chat-ownership';

const MAX_CONNECTIONS_PER_USER = 8;
const MAX_MESSAGES_PER_SECOND = 20;
/** Cap in-flight + queued frames so slow handlers cannot retain unbounded work. */
const MAX_PENDING_MESSAGES = MAX_MESSAGES_PER_SECOND;
const MESSAGE_RATE_WINDOW_MS = 1_000;

/**
 * Applied process-wide in `app.ts`, so these bounds are every browser socket's,
 * not just this route's. The two byte limits live in `@mangostudio/shared` for
 * that reason: a route that has to stay under them can derive its own limits
 * from the same constants instead of copying the numbers.
 */
export const REALTIME_WEBSOCKET_OPTIONS = {
  idleTimeout: REALTIME_IDLE_TIMEOUT_SECONDS,
  maxPayloadLength: HUB_WEBSOCKET_MAX_PAYLOAD_BYTES,
  backpressureLimit: HUB_WEBSOCKET_BACKPRESSURE_LIMIT_BYTES,
  closeOnBackpressureLimit: true,
} as const;

/**
 * Topics whose entire audience is the one authenticated user.
 *
 * They need no ownership check beyond the session that opened the socket,
 * unlike `git:<chatId>`, which names a resource the user may not own.
 */
const USER_SCOPED_TOPICS: ReadonlySet<string> = new Set<string>([
  SETTINGS_TOPIC,
  ENVIRONMENTS_TOPIC,
  EXTERNAL_AGENTS_TOPIC,
  ACTIVITY_TOPIC,
  CHATS_TOPIC,
  CHAT_ACTIVITY_TOPIC,
]);

/**
 * `repo:<key>` is user-scoped too, though it names a resource. The key is an
 * opaque digest of a repository the hub resolved, and a repo frame is published
 * to the bus under the id of the user whose write it was, so a socket only ever
 * receives frames for the repositories of its own account. A key that matches
 * nothing the user owns is simply a topic that never fires; there is nothing to
 * enumerate and no ownership to check.
 */
function isUserScopedTopic(topic: string): boolean {
  return USER_SCOPED_TOPICS.has(topic) || parseRepoTopic(topic) !== undefined;
}

type RejectionReason = BrowserSocketRejection;

interface RealtimeSocketState {
  session: BrowserSession | null;
  userId: string | null;
  rejection: RejectionReason;
  topics: Set<string>;
  invalidMessageCount: number;
  rateWindowStartedAt: number;
  rateWindowMessageCount: number;
  pendingMessageCount: number;
  connectionRegistered: boolean;
  unsubscribeBus: (() => void) | null;
  releaseSession: (() => void) | null;
  cleanedUp: boolean;
  /** Serializes async message handlers so topic state cannot race across frames. */
  messageChain: Promise<void>;
}

interface RealtimeRouteDependencies {
  bus?: RealtimeBus;
  now?: () => number;
  resolveSession?: (headers: Headers) => Promise<BrowserSession | null>;
  ownsChat?: (chatId: string, userId: string) => Promise<boolean>;
  allowedOrigins?: readonly string[];
}

interface RealtimeSocket {
  id: string;
  send(
    message:
      | RealtimeErrorMessage
      | RealtimeInvalidateEvent
      | { type: 'ready' | 'pong' }
      | { type: 'subscribed'; topics: string[] }
  ): unknown;
  close(code?: number, reason?: string): unknown;
  cork(callback: () => void): unknown;
  /**
   * Elysia flattens derived values onto the socket context rather than
   * nesting them under `data`, which now carries the route's own wiring.
   */
  realtimeSocket: RealtimeSocketState;
}

const logger = createDiagnosticLogger('realtime-ws');

function errorMessage(error: string, code: ErrorCode): RealtimeErrorMessage {
  return { type: 'error', error, code };
}

function sendAndClose(
  ws: RealtimeSocket,
  message: RealtimeErrorMessage,
  closeCode: number,
  reason: string
): void {
  ws.cork(() => {
    ws.send(message);
    ws.close(closeCode, reason);
  });
}

async function ownsChat(chatId: string, userId: string): Promise<boolean> {
  try {
    await assertChatOwnership(chatId, userId, getDb());
    return true;
  } catch (error) {
    if (error instanceof ChatNotFoundError) return false;
    throw error;
  }
}

export function createRealtimeRoutes(dependencies: RealtimeRouteDependencies = {}) {
  const bus = dependencies.bus ?? getRealtimeBus();
  const now = dependencies.now ?? Date.now;
  const verifyChatOwnership = dependencies.ownsChat ?? ownsChat;
  const resolveHandshake = createBrowserSocketHandshake({
    resolveSession: dependencies.resolveSession,
    allowedOrigins: dependencies.allowedOrigins,
    onSessionResolutionError: (error) => {
      logger.error('session_resolution_failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    },
  });
  const connectionsByUser = new Map<string, Set<string>>();

  function cleanupConnection(state: RealtimeSocketState, socketId: string): void {
    if (state.cleanedUp) return;
    state.cleanedUp = true;
    state.unsubscribeBus?.();
    state.unsubscribeBus = null;
    state.releaseSession?.();
    state.releaseSession = null;

    if (!state.connectionRegistered || !state.userId) return;
    const connections = connectionsByUser.get(state.userId);
    connections?.delete(socketId);
    if (connections?.size === 0) connectionsByUser.delete(state.userId);
    state.connectionRegistered = false;
  }

  /** Refuses a socket without a session, at the handshake or once its session ended. */
  function rejectUnauthorized(ws: RealtimeSocket): void {
    cleanupConnection(ws.realtimeSocket, ws.id);
    sendAndClose(
      ws,
      errorMessage('Unauthorized', ERROR_CODES.UNAUTHORIZED),
      REALTIME_CLOSE_CODES.UNAUTHORIZED,
      'Unauthorized'
    );
  }

  function failSocket(ws: RealtimeSocket, error: unknown): void {
    const state = ws.realtimeSocket;
    logger.error('handler_failed', {
      userId: state.userId,
      error: error instanceof Error ? error.message : String(error),
    });
    cleanupConnection(state, ws.id);
    sendAndClose(
      ws,
      errorMessage('Unexpected realtime server error', ERROR_CODES.INTERNAL),
      REALTIME_CLOSE_CODES.INTERNAL_ERROR,
      'Internal error'
    );
  }

  function registerConnection(ws: RealtimeSocket, userId: string): boolean {
    let connections = connectionsByUser.get(userId);
    if (!connections) {
      connections = new Set();
      connectionsByUser.set(userId, connections);
    }
    if (connections.size >= MAX_CONNECTIONS_PER_USER) return false;
    connections.add(ws.id);
    ws.realtimeSocket.connectionRegistered = true;
    return true;
  }

  function acceptsMessage(state: RealtimeSocketState): boolean {
    const currentTime = now();
    if (currentTime - state.rateWindowStartedAt >= MESSAGE_RATE_WINDOW_MS) {
      state.rateWindowStartedAt = currentTime;
      state.rateWindowMessageCount = 0;
    }
    state.rateWindowMessageCount += 1;
    return state.rateWindowMessageCount <= MAX_MESSAGES_PER_SECOND;
  }

  async function subscribe(ws: RealtimeSocket, message: RealtimeClientMessage): Promise<void> {
    if (message.type !== 'subscribe') return;
    const state = ws.realtimeSocket;
    if (!state.userId) return;
    const accepted = new Set<string>();

    for (const topic of message.topics) {
      if (state.topics.has(topic) || accepted.has(topic)) continue;
      if (isUserScopedTopic(topic)) {
        accepted.add(topic);
        continue;
      }

      const chatId = parseGitTopic(topic);
      if (!chatId) {
        ws.send(errorMessage('Unsupported realtime topic', ERROR_CODES.UNSUPPORTED));
        continue;
      }
      if (!(await verifyChatOwnership(chatId, state.userId))) {
        ws.send(errorMessage('Realtime topic is unavailable', ERROR_CODES.NOT_FOUND));
        continue;
      }
      accepted.add(topic);
    }

    // Message handlers are serialized per socket, so this check sees committed
    // topics from prior frames and cannot race another subscribe commit.
    if (state.topics.size + accepted.size > MAX_REALTIME_ACTIVE_TOPICS) {
      ws.send(errorMessage('Realtime subscription limit exceeded', ERROR_CODES.RATE_LIMITED));
      return;
    }
    for (const topic of accepted) state.topics.add(topic);
    // Ack the effective active subset of the request. Newly activated topics
    // still commit first; already-active topics are included so an idempotent
    // re-subscribe (client replaying its desired set) still gets a barrier.
    // Empty, failed, and atomic topic-limit rejects still send no ack.
    const activated = [...new Set(message.topics.filter((topic) => state.topics.has(topic)))];
    if (activated.length > 0) {
      ws.send({ type: 'subscribed', topics: activated });
    }
  }

  return new Elysia({ name: 'realtime-routes' })
    .derive(async ({ request }) => {
      const { session, rejection } = await resolveHandshake(request.headers);

      return {
        realtimeSocket: {
          session,
          userId: session?.userId ?? null,
          rejection,
          topics: new Set<string>(),
          invalidMessageCount: 0,
          rateWindowStartedAt: now(),
          rateWindowMessageCount: 0,
          pendingMessageCount: 0,
          connectionRegistered: false,
          unsubscribeBus: null,
          releaseSession: null,
          cleanedUp: false,
          messageChain: Promise.resolve(),
        } satisfies RealtimeSocketState,
      };
    })
    .ws('/ws', {
      response: RealtimeServerMessageSchema,
      open(ws) {
        const socket = ws as unknown as RealtimeSocket;
        const state = socket.realtimeSocket;

        if (state.rejection === 'forbidden') {
          sendAndClose(
            socket,
            errorMessage('Origin is not allowed', ERROR_CODES.PERMISSION_DENIED),
            REALTIME_CLOSE_CODES.FORBIDDEN,
            'Forbidden'
          );
          return;
        }
        if (state.rejection === 'internal') {
          failSocket(socket, new Error('Session resolution failed'));
          return;
        }
        if (state.rejection === 'unauthorized' || !state.session || !state.userId) {
          rejectUnauthorized(socket);
          return;
        }
        if (!registerConnection(socket, state.userId)) {
          sendAndClose(
            socket,
            errorMessage('Realtime connection limit exceeded', ERROR_CODES.RATE_LIMITED),
            REALTIME_CLOSE_CODES.RATE_LIMITED,
            'Rate limited'
          );
          return;
        }

        state.releaseSession = sessionConnections.track(state.session, () =>
          rejectUnauthorized(socket)
        );
        if (state.cleanedUp) return;

        try {
          state.unsubscribeBus = bus.subscribe(state.userId, (event) => {
            if (!state.topics.has(event.topic)) return;
            try {
              socket.send(event);
            } catch (error) {
              failSocket(socket, error);
            }
          });
          socket.send({ type: 'ready' });
        } catch (error) {
          failSocket(socket, error);
        }
      },
      async message(ws, incomingMessage) {
        const socket = ws as unknown as RealtimeSocket;
        const state = socket.realtimeSocket;
        if (state.cleanedUp || state.rejection || !state.userId) return;

        // Admit before enqueue so slow subscribe ownership work cannot reset the
        // rate window between frames or retain an unbounded pending chain.
        if (!acceptsMessage(state)) {
          cleanupConnection(state, socket.id);
          sendAndClose(
            socket,
            errorMessage('Realtime message rate exceeded', ERROR_CODES.RATE_LIMITED),
            REALTIME_CLOSE_CODES.RATE_LIMITED,
            'Rate limited'
          );
          return;
        }
        if (state.pendingMessageCount >= MAX_PENDING_MESSAGES) {
          cleanupConnection(state, socket.id);
          sendAndClose(
            socket,
            errorMessage('Realtime message queue limit exceeded', ERROR_CODES.RATE_LIMITED),
            REALTIME_CLOSE_CODES.RATE_LIMITED,
            'Rate limited'
          );
          return;
        }

        state.pendingMessageCount += 1;
        const run = async (): Promise<void> => {
          try {
            if (state.cleanedUp || state.rejection || !state.userId) return;

            if (!Value.Check(RealtimeClientMessageSchema, incomingMessage)) {
              state.invalidMessageCount += 1;
              const validationError = errorMessage(
                'Invalid realtime message',
                ERROR_CODES.VALIDATION
              );
              if (state.invalidMessageCount >= 2) {
                cleanupConnection(state, socket.id);
                sendAndClose(
                  socket,
                  validationError,
                  REALTIME_CLOSE_CODES.INVALID_MESSAGE,
                  'Invalid message'
                );
              } else {
                socket.send(validationError);
              }
              return;
            }

            const message = incomingMessage as RealtimeClientMessage;
            if (message.type === 'ping') {
              socket.send({ type: 'pong' });
              return;
            }
            if (message.type === 'unsubscribe') {
              for (const topic of message.topics) {
                if (isUserScopedTopic(topic) || parseGitTopic(topic)) {
                  state.topics.delete(topic);
                } else {
                  socket.send(errorMessage('Unsupported realtime topic', ERROR_CODES.UNSUPPORTED));
                }
              }
              return;
            }
            await subscribe(socket, message);
          } catch (error) {
            failSocket(socket, error);
          } finally {
            state.pendingMessageCount = Math.max(0, state.pendingMessageCount - 1);
          }
        };

        // Keep the chain alive after failures so later frames still serialize.
        const queued = state.messageChain.then(run, run);
        state.messageChain = queued.then(
          () => undefined,
          () => undefined
        );
        await queued;
      },
      close(ws) {
        const socket = ws as unknown as RealtimeSocket;
        cleanupConnection(socket.realtimeSocket, socket.id);
      },
    });
}

export const realtimeRoutes = createRealtimeRoutes();
