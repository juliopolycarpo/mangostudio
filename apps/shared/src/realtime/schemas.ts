import Type, { type Static } from 'typebox';

import { ApiErrorResponseSchema } from '../errors/schemas';

/**
 * Settings invalidation sections. The first five are the settings pages.
 * `models` is what a connector change moves: the model list and the connectors.
 * `tool-identity` is the tool identity registry, which shares the topic because
 * it is one more per-user preference store — but it is read far outside
 * settings, so its subscriber lives with the identity query.
 */
export const SettingsScopeSchema = Type.Union([
  Type.Literal('app'),
  Type.Literal('provider'),
  Type.Literal('tool'),
  Type.Literal('agent'),
  Type.Literal('mcp'),
  Type.Literal('models'),
  Type.Literal('tool-identity'),
]);
export type SettingsScope = Static<typeof SettingsScopeSchema>;

export const SETTINGS_SCOPES: readonly SettingsScope[] = SettingsScopeSchema.anyOf.map(
  (literal) => literal.const
);

/** Git panel cache slices. Single source of truth for the frontend's write-scope map. */
export const GitScopeSchema = Type.Union([
  Type.Literal('state'),
  Type.Literal('stashes'),
  Type.Literal('branches'),
  Type.Literal('history'),
  Type.Literal('commits'),
  Type.Literal('diffs'),
  Type.Literal('github'),
]);
export type GitScope = Static<typeof GitScopeSchema>;

export const GIT_SCOPES: readonly GitScope[] = GitScopeSchema.anyOf.map((literal) => literal.const);

export const SETTINGS_TOPIC = 'settings' as const;
export const ENVIRONMENTS_TOPIC = 'environments' as const;
/**
 * External-agent discovery answers, separate from the environments topic on
 * purpose.
 *
 * The two mean different things. `environments` means the machine changed —
 * a runtime connected or dropped, an environment was edited — and every
 * in-process cache keyed on it is dropped in response. This topic means only
 * that a background probe learned something better about a machine that did not
 * change, so nothing may reset a cache on it: a signal that invalidated the
 * discovery cache would make the next request miss, probe, publish and reset
 * again, one vendor subprocess per cycle, per user, without end.
 */
export const EXTERNAL_AGENTS_TOPIC = 'external-agents' as const;
/**
 * "Something worth reporting happened on this account."
 *
 * One topic for every activity kind rather than one per producer: the feed is a
 * single query and wants one coarse signal. Splitting it by kind would buy
 * nothing but frames.
 *
 * It means "a row was added to the feed" and nothing else. A chat whose
 * `updatedAt` moved without a feed row is {@link CHATS_TOPIC}, so a listener
 * for one is never woken by the other.
 */
export const ACTIVITY_TOPIC = 'activity' as const;
/**
 * "A chat this account can see changed": a row was created, edited, deleted, or
 * moved in the list by a turn, a compaction, or a message written through the API,
 * or a turn started in it. The two frames of a turn are what a tab that did not
 * start it follows it by.
 *
 * Separate from {@link ACTIVITY_TOPIC} because the two readers disagree about
 * what a frame means. The chat list refetches on every frame, and the feed
 * refetches on every frame; sharing one topic made a git commit refetch the chat
 * list and a cancelled turn refetch the feed, each answered with what the tab
 * already had.
 */
export const CHATS_TOPIC = 'chats' as const;
/**
 * "A live turn started, ended, began to wait for the person or stopped waiting."
 *
 * Its own topic because a wait changes no chat: on {@link CHATS_TOPIC} every
 * approval would refetch the loaded pages of the chat list.
 */
export const CHAT_ACTIVITY_TOPIC = 'chat-activity' as const;

const GIT_TOPIC_PREFIX = 'git:' as const;
const REPO_TOPIC_PREFIX = 'repo:' as const;
/** Topics one subscribe or unsubscribe frame may carry. */
export const MAX_REALTIME_TOPICS_PER_MESSAGE = 32;
/**
 * Topics one socket may have active at once. The hub refuses a subscribe frame
 * that would leave more, whole and with no ack, so a client budgets its topic
 * sets against this rather than the per-message cap.
 */
export const MAX_REALTIME_ACTIVE_TOPICS = 64;
const MAX_REALTIME_TOPIC_LENGTH = 256;

/**
 * The opaque repository identity a `repo:<key>` topic is named by. The hub
 * derives it (a digest of the environment and the repository's resolved common
 * directory), so a client never builds one: it subscribes with the key the git
 * state endpoints hand back. URL-safe characters only, so the key never needs
 * escaping inside a topic and no path ever travels over the socket.
 */
export const REPO_KEY_MAX_LENGTH = 64;
const REPO_KEY_PATTERN = '^[A-Za-z0-9_-]{1,64}$';
const REPO_KEY_REGEX = new RegExp(REPO_KEY_PATTERN);
export const RepoKeySchema = Type.String({ pattern: REPO_KEY_PATTERN });
export type RepoKey = Static<typeof RepoKeySchema>;

/** Topic string for git-panel invalidation scoped to one chat. */
export function gitTopic(chatId: string): string {
  if (chatId.length === 0) {
    throw new TypeError('chatId must not be empty');
  }
  const topic = `${GIT_TOPIC_PREFIX}${chatId}`;
  if (topic.length > MAX_REALTIME_TOPIC_LENGTH) {
    throw new TypeError(`git topic must not exceed ${MAX_REALTIME_TOPIC_LENGTH} characters`);
  }
  return topic;
}

/** Chat id encoded in a git invalidation topic (`git:<chatId>`). */
export function parseGitTopic(topic: string): string | undefined {
  if (!topic.startsWith(GIT_TOPIC_PREFIX) || topic.length > MAX_REALTIME_TOPIC_LENGTH) {
    return undefined;
  }
  const chatId = topic.slice(GIT_TOPIC_PREFIX.length);
  return chatId.length > 0 ? chatId : undefined;
}

/** True when `value` is a key the hub could have issued; a client checks before it subscribes. */
export function isRepoKey(value: string): boolean {
  return REPO_KEY_REGEX.test(value);
}

/**
 * Topic string for git and GitHub writes scoped to one repository, whichever
 * chat or checkout made them. Where `git:<chatId>` reaches one chat, this
 * reaches every chat of the account that sits in the same repository, linked
 * worktrees included.
 */
export function repoTopic(repoKey: string): string {
  if (!REPO_KEY_REGEX.test(repoKey)) {
    throw new TypeError(
      `repo key must match ${REPO_KEY_PATTERN} (received ${repoKey.length} characters)`
    );
  }
  return `${REPO_TOPIC_PREFIX}${repoKey}`;
}

/** Repository key encoded in a repo invalidation topic (`repo:<key>`). */
export function parseRepoTopic(topic: string): string | undefined {
  if (!topic.startsWith(REPO_TOPIC_PREFIX)) return undefined;
  const repoKey = topic.slice(REPO_TOPIC_PREFIX.length);
  return REPO_KEY_REGEX.test(repoKey) ? repoKey : undefined;
}

const TopicsArraySchema = Type.Array(
  Type.String({ minLength: 1, maxLength: MAX_REALTIME_TOPIC_LENGTH }),
  {
    minItems: 1,
    maxItems: MAX_REALTIME_TOPICS_PER_MESSAGE,
  }
);

export const RealtimeSubscribeMessageSchema = Type.Object(
  {
    type: Type.Literal('subscribe'),
    topics: TopicsArraySchema,
  },
  { additionalProperties: false }
);
export type RealtimeSubscribeMessage = Static<typeof RealtimeSubscribeMessageSchema>;

export const RealtimeUnsubscribeMessageSchema = Type.Object(
  {
    type: Type.Literal('unsubscribe'),
    topics: TopicsArraySchema,
  },
  { additionalProperties: false }
);
export type RealtimeUnsubscribeMessage = Static<typeof RealtimeUnsubscribeMessageSchema>;

export const RealtimePingMessageSchema = Type.Object(
  {
    type: Type.Literal('ping'),
  },
  { additionalProperties: false }
);
export type RealtimePingMessage = Static<typeof RealtimePingMessageSchema>;

export const RealtimeClientMessageSchema = Type.Union([
  RealtimeSubscribeMessageSchema,
  RealtimeUnsubscribeMessageSchema,
  RealtimePingMessageSchema,
]);
export type RealtimeClientMessage = Static<typeof RealtimeClientMessageSchema>;

export const RealtimeReadyMessageSchema = Type.Object(
  {
    type: Type.Literal('ready'),
  },
  { additionalProperties: false }
);
export type RealtimeReadyMessage = Static<typeof RealtimeReadyMessageSchema>;

export const RealtimeSubscribedMessageSchema = Type.Object(
  {
    type: Type.Literal('subscribed'),
    topics: TopicsArraySchema,
  },
  { additionalProperties: false }
);
export type RealtimeSubscribedMessage = Static<typeof RealtimeSubscribedMessageSchema>;

export const RealtimePongMessageSchema = Type.Object(
  {
    type: Type.Literal('pong'),
  },
  { additionalProperties: false }
);
export type RealtimePongMessage = Static<typeof RealtimePongMessageSchema>;

/**
 * Request header a writer sends so the hub can name it on the invalidation its
 * write produces. Lowercase: it is also the key Elysia reads the header under.
 */
export const REALTIME_WRITER_ID_HEADER = 'x-mangostudio-writer-id' as const;

/**
 * Optional headers on a write to something several tabs can edit: the revision
 * the edit was made on, and the writing tab's id, which the hub echoes on the
 * realtime invalidation so that tab can recognise its own write.
 *
 * With `if-match`, the hub answers 409 when the stored state is no longer that
 * one. A write that omits it is not checked against what the caller last read.
 *
 * The writer id is deliberately a bare string here: a malformed one must cost
 * the tab a redundant refetch, never a rejected save. The hub drops it from the
 * event instead (see `RealtimeWriterIdSchema`).
 */
export const RevisionedWriteHeadersSchema = Type.Object({
  'if-match': Type.Optional(Type.String()),
  [REALTIME_WRITER_ID_HEADER]: Type.Optional(Type.String()),
});

/**
 * Opaque id a browser tab picks for itself (one per page load) and sends with
 * its writes, so the tab can recognise the invalidation its own write caused
 * and tell it from another tab's. A correlation token, not an identity: the
 * hub never trusts it for anything but echoing it back to the same user's
 * sockets, and a missing or malformed one only costs the tab a redundant
 * refetch.
 */
export const RealtimeWriterIdSchema = Type.String({ minLength: 1, maxLength: 64 });
export type RealtimeWriterId = Static<typeof RealtimeWriterIdSchema>;

const RealtimeSettingsInvalidateMessageSchema = Type.Object(
  {
    type: Type.Literal('invalidate'),
    topic: Type.Literal(SETTINGS_TOPIC),
    scopes: Type.Optional(Type.Array(SettingsScopeSchema, { minItems: 1 })),
    /**
     * Who wrote, when the writer named itself. Absent for a hub-originated
     * event (library detection landing) and for a client that sent no id, so
     * every tab treats those as someone else's change.
     */
    writerId: Type.Optional(RealtimeWriterIdSchema),
  },
  { additionalProperties: false }
);

const RealtimeGitInvalidateMessageSchema = Type.Object(
  {
    type: Type.Literal('invalidate'),
    topic: Type.String({ pattern: '^git:.+$', maxLength: MAX_REALTIME_TOPIC_LENGTH }),
    scopes: Type.Optional(Type.Array(GitScopeSchema, { minItems: 1 })),
  },
  { additionalProperties: false }
);

const RealtimeRepoInvalidateMessageSchema = Type.Object(
  {
    type: Type.Literal('invalidate'),
    topic: Type.String({
      pattern: `^${REPO_TOPIC_PREFIX}[A-Za-z0-9_-]{1,${REPO_KEY_MAX_LENGTH}}$`,
    }),
    scopes: Type.Optional(Type.Array(GitScopeSchema, { minItems: 1 })),
  },
  { additionalProperties: false }
);

const RealtimeEnvironmentsInvalidateMessageSchema = Type.Object(
  {
    type: Type.Literal('invalidate'),
    topic: Type.Literal(ENVIRONMENTS_TOPIC),
    /** Keeps the invalidate union ergonomic while rejecting scopes on this topic. */
    scopes: Type.Optional(Type.Never()),
  },
  { additionalProperties: false }
);

const RealtimeExternalAgentsInvalidateMessageSchema = Type.Object(
  {
    type: Type.Literal('invalidate'),
    topic: Type.Literal(EXTERNAL_AGENTS_TOPIC),
    /** Keeps the invalidate union ergonomic while rejecting scopes on this topic. */
    scopes: Type.Optional(Type.Never()),
  },
  { additionalProperties: false }
);

const RealtimeActivityInvalidateMessageSchema = Type.Object(
  {
    type: Type.Literal('invalidate'),
    topic: Type.Literal(ACTIVITY_TOPIC),
    /** Keeps the invalidate union ergonomic while rejecting scopes on this topic. */
    scopes: Type.Optional(Type.Never()),
  },
  { additionalProperties: false }
);

const RealtimeChatsInvalidateMessageSchema = Type.Object(
  {
    type: Type.Literal('invalidate'),
    topic: Type.Literal(CHATS_TOPIC),
    /** Keeps the invalidate union ergonomic while rejecting scopes on this topic. */
    scopes: Type.Optional(Type.Never()),
  },
  { additionalProperties: false }
);

const RealtimeChatActivityInvalidateMessageSchema = Type.Object(
  {
    type: Type.Literal('invalidate'),
    topic: Type.Literal(CHAT_ACTIVITY_TOPIC),
    /** Keeps the invalidate union ergonomic while rejecting scopes on this topic. */
    scopes: Type.Optional(Type.Never()),
  },
  { additionalProperties: false }
);

export const RealtimeInvalidateMessageSchema = Type.Union([
  RealtimeSettingsInvalidateMessageSchema,
  RealtimeEnvironmentsInvalidateMessageSchema,
  RealtimeExternalAgentsInvalidateMessageSchema,
  RealtimeActivityInvalidateMessageSchema,
  RealtimeChatsInvalidateMessageSchema,
  RealtimeChatActivityInvalidateMessageSchema,
  RealtimeGitInvalidateMessageSchema,
  RealtimeRepoInvalidateMessageSchema,
]);
export type RealtimeInvalidateMessage = Static<typeof RealtimeInvalidateMessageSchema>;

/** Payload published on the in-process bus (invalidation signals only). */
export type RealtimeInvalidateEvent = RealtimeInvalidateMessage;

export const RealtimeErrorMessageSchema = Type.Interface(
  [
    Type.Object({
      type: Type.Literal('error'),
    }),
    ApiErrorResponseSchema,
  ],
  {},
  { additionalProperties: false }
);
export type RealtimeErrorMessage = Static<typeof RealtimeErrorMessageSchema>;

export const RealtimeServerMessageSchema = Type.Union([
  RealtimeReadyMessageSchema,
  RealtimeSubscribedMessageSchema,
  RealtimePongMessageSchema,
  RealtimeInvalidateMessageSchema,
  RealtimeErrorMessageSchema,
]);
export type RealtimeServerMessage = Static<typeof RealtimeServerMessageSchema>;

/**
 * Server-side idle timeout. Clients derive their heartbeat interval from this
 * value so the ping cadence cannot drift away from the window it must beat.
 */
export const REALTIME_IDLE_TIMEOUT_SECONDS = 60;

/**
 * Largest payload any hub WebSocket route accepts. Applied process-wide, so it
 * bounds every browser socket, not just `/api/ws`. uWebSockets refuses a payload
 * *greater* than this, so a client limit equal to it is the largest that still
 * arrives; anything above closes the socket with 1009.
 */
export const HUB_WEBSOCKET_MAX_PAYLOAD_BYTES = 16 * 1024;

/**
 * Queued-bytes ceiling before the hub closes a socket for backpressure. A route
 * that queues its own frames must stay below this rather than let Bun decide.
 */
export const HUB_WEBSOCKET_BACKPRESSURE_LIMIT_BYTES = 64 * 1024;

/** Stable close codes used by WebSocket clients to choose reconnect behavior. */
export const REALTIME_CLOSE_CODES = {
  INVALID_MESSAGE: 4400,
  UNAUTHORIZED: 4401,
  FORBIDDEN: 4403,
  RATE_LIMITED: 4429,
  INTERNAL_ERROR: 1011,
} as const;
