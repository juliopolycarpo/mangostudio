import Type, { type Static } from 'typebox';

import { AgentIdSchema } from '../agents/schemas';
import {
  ExternalAgentTargetIdSchema,
  ExternalApprovalRoutingSchema,
  ExternalPermissionLevelSchema,
  ExternalVendorIdSchema,
} from '../external-agents/choices';
import { OperationIdSchema } from '../operations';
import { PAGE_LIMIT_DEFAULT, PAGE_LIMIT_MAX } from './page-limit';

const InteractionModeSchema = Type.Union([
  Type.Literal('chat'),
  Type.Literal('agent'),
  Type.Literal('image'),
]);

/**
 * Re-exported from its own bounded context so the runner union keeps reading in
 * one place. `external-agents` owns the definition; nothing about *which*
 * external agents exist belongs to the chat contract.
 */
export {
  type ExternalAgentTargetId,
  ExternalAgentTargetIdSchema,
} from '../external-agents/choices';

/**
 * Who runs a chat's turns. Deliberately excludes anything the server owns —
 * the vendor's native session handle, runtime session, canonical workspace,
 * vendor account, and effective settings live in a separate server-owned
 * table that no client request can write.
 */
export const ChatRunnerConfigurationSchema = Type.Union([
  Type.Object({ kind: Type.Literal('mangostudio'), agentId: AgentIdSchema }),
  Type.Object({ kind: Type.Literal('external'), targetId: ExternalAgentTargetIdSchema }),
]);

export type ChatRunnerConfiguration = Static<typeof ChatRunnerConfigurationSchema>;

/**
 * The permission choice a chat carries into every external turn.
 *
 * Kept out of {@link ChatRunnerConfigurationSchema} because the two answer
 * different questions and change on different schedules: the runner is who runs
 * the turn, this is what that runner may do. A MangoStudio chat simply never
 * sets it — MangoStudio's own tool permissions are settings, not a per-chat pair.
 *
 * Both axes are optional. Absent means "not chosen yet", which the server
 * resolves to the restrictive end of each axis rather than to a vendor default;
 * writing one in on chat creation would make an unmade choice indistinguishable
 * from a deliberate one.
 */
export const ChatRunnerPermissionsSchema = Type.Object({
  level: Type.Optional(ExternalPermissionLevelSchema),
  routing: Type.Optional(ExternalApprovalRoutingSchema),
});

export type ChatRunnerPermissions = Static<typeof ChatRunnerPermissionsSchema>;

/**
 * The model and effort a chat carries into every external turn.
 *
 * A sibling of {@link ChatRunnerPermissionsSchema} rather than a field on it,
 * because the two are not the same kind of choice and must not be read the same
 * way. A permission is a *privilege*, so an unrecognized stored value resolves
 * to the restrictive end of its axis — there is always a safe answer. A model
 * is not a privilege and has no restrictive end: the only sane fallback is the
 * vendor's own default, which is what absence already means.
 *
 * So an unrecognized value here is **dropped, never substituted**. Both fields
 * carry vendor ids, opaque to MangoStudio and validated only for shape — the
 * API has no catalog to check them against, because a catalog is per runtime.
 * Whether a value still names a model the vendor offers is decided at send
 * time by `pickModel`, and whether it is safe on a command line is decided by
 * the adapter that builds one. Neither question can be answered here, and
 * answering one of them badly is how a stored string reaches argv.
 */
export const ChatRunnerModelSelectionSchema = Type.Object({
  model: Type.Optional(ExternalVendorIdSchema),
  effort: Type.Optional(ExternalVendorIdSchema),
});

export type ChatRunnerModelSelection = Static<typeof ChatRunnerModelSelectionSchema>;

export const ChatAttachmentKindSchema = Type.Union([
  Type.Literal('image'),
  Type.Literal('text'),
  Type.Literal('pdf'),
  Type.Literal('data'),
  Type.Literal('unknown'),
]);

export type ChatAttachmentKind = Static<typeof ChatAttachmentKindSchema>;
const ContextModeSchema = Type.Union([
  Type.Literal('stateful'),
  Type.Literal('stateless-loop'),
  Type.Literal('replay'),
  Type.Literal('compacted'),
  Type.Literal('degraded'),
]);
export const ContextSeveritySchema = Type.Union([
  Type.Literal('normal'),
  Type.Literal('info'),
  Type.Literal('warning'),
  Type.Literal('danger'),
  Type.Literal('critical'),
]);

export const ContextCompactionBehaviorSchema = Type.Union([
  Type.Literal('ask'),
  Type.Literal('auto_compact_current_chat'),
  Type.Literal('continue_with_summary_new_chat'),
  Type.Literal('off'),
]);

export type ContextCompactionBehavior = Static<typeof ContextCompactionBehaviorSchema>;

export const ContextInfoSchema = Type.Object({
  estimatedInputTokens: Type.Number(),
  contextLimit: Type.Number(),
  estimatedUsageRatio: Type.Number(),
  mode: ContextModeSchema,
  /** Banded by the default thresholds. The app bands the ratio by the user's own. */
  severity: ContextSeveritySchema,
});

export type ContextInfo = Static<typeof ContextInfoSchema>;

export const ChatSchema = Type.Object({
  id: Type.String(),
  title: Type.String(),
  createdAt: Type.Number(),
  updatedAt: Type.Number(),
  model: Type.Union([Type.String(), Type.Null()]),
  textModel: Type.Union([Type.String(), Type.Null()]),
  imageModel: Type.Union([Type.String(), Type.Null()]),
  runner: ChatRunnerConfigurationSchema,
  runnerPermissions: ChatRunnerPermissionsSchema,
  runnerModelSelection: ChatRunnerModelSelectionSchema,
  workdir: Type.Union([Type.String(), Type.Null()]),
  environmentId: Type.String({ minLength: 1 }),
  restrictToolsToWorkdir: Type.Union([Type.Boolean(), Type.Null()]),
  contextInfo: Type.Optional(Type.Union([ContextInfoSchema, Type.Null()])),
});

export type Chat = Static<typeof ChatSchema>;

/** The longest `q` `GET /api/chats` accepts; a longer one is refused with a 422. */
export const CHAT_SEARCH_MAX_LENGTH = 100;

/** Query of `GET /api/chats`. */
export const ListChatsQuerySchema = Type.Object({
  /**
   * Chats per page, 1 to `PAGE_LIMIT_MAX`; `PAGE_LIMIT_DEFAULT` when absent. A value outside
   * that range or not an integer is refused with a 422, like the other paged routes.
   */
  limit: Type.Optional(
    Type.Integer({ minimum: 1, maximum: PAGE_LIMIT_MAX, default: PAGE_LIMIT_DEFAULT })
  ),
  /**
   * The `nextCursor` of the previous page, passed back unchanged. The value is
   * opaque: it encodes the position of the last chat of that page in the list
   * order, so a chat created, bumped or deleted meanwhile moves no later page.
   * A value that is not a cursor this server issued is rejected with a 400.
   */
  cursor: Type.Optional(Type.String()),
  /**
   * Keeps only the chats whose title, workdir folder name or runner label
   * contains this text (compared without regard to case or accents), newest first
   * and paged like the whole list. Surrounding whitespace is ignored and a blank
   * value lists everything. At most `CHAT_SEARCH_MAX_LENGTH` characters, else 422.
   */
  q: Type.Optional(Type.String({ maxLength: CHAT_SEARCH_MAX_LENGTH })),
});

export type ListChatsQuery = Static<typeof ListChatsQuerySchema>;

/**
 * One page of the chat list, most recently updated first (chats that share a
 * millisecond keep creation order).
 *
 * `nextCursor` is `null` on the last page; otherwise it is an opaque token to
 * send back as `cursor`.
 */
export const ChatListPageSchema = Type.Object({
  items: Type.Array(ChatSchema),
  nextCursor: Type.Union([Type.String(), Type.Null()]),
});

export type ChatListPage = Static<typeof ChatListPageSchema>;

/**
 * What a chat with a live turn is doing: `waiting` while the turn is stopped on
 * the person (an approval, an external agent's question, an MCP form), else
 * `answering`.
 */
const ChatActivityStateSchema = Type.Union([Type.Literal('answering'), Type.Literal('waiting')]);

export type ChatActivityState = Static<typeof ChatActivityStateSchema>;

/**
 * Body of `GET /api/chats/activity`: the account's chats with a live turn. A
 * chat that is not listed has none. Read apart from the chat list, so a turn or
 * a wait that begins or ends costs one small read and no page of the list.
 */
export const ChatActivityListSchema = Type.Object({
  items: Type.Array(Type.Object({ chatId: Type.String(), state: ChatActivityStateSchema })),
});

export type ChatActivityList = Static<typeof ChatActivityListSchema>;

/** Every chat that shares a working folder on one machine, as one entry. */
const ChatFolderSchema = Type.Object({
  environmentId: Type.String(),
  workdir: Type.String(),
  sessionCount: Type.Integer({ minimum: 1 }),
  /** The most recently active chat in the folder. */
  latestChat: Type.Object({ id: Type.String(), title: Type.String() }),
  /** One runner per harness used in the folder, most recently active first. */
  runners: Type.Array(ChatRunnerConfigurationSchema),
});

export type ChatFolder = Static<typeof ChatFolderSchema>;

/**
 * Totals over all of an account's chats, which a client that holds only some
 * pages of the chat list cannot add up itself.
 */
export const ChatOverviewSchema = Type.Object({
  /** Most recently active first. */
  folders: Type.Array(ChatFolderSchema),
  /**
   * Chats active in the last seven days, by harness: `mangostudio` or an
   * external agent's target id. A harness with none is absent.
   */
  weeklySessions: Type.Record(Type.String(), Type.Integer({ minimum: 1 })),
});

export type ChatOverview = Static<typeof ChatOverviewSchema>;

/** What deleting a chat removes beyond its messages, for the question asked first. */
export const ChatDeletionPreviewSchema = Type.Object({
  /** Images made in the chat, which leave the gallery with it. */
  imageCount: Type.Integer({ minimum: 0 }),
});

export type ChatDeletionPreview = Static<typeof ChatDeletionPreviewSchema>;

export const ContextSettingsSchema = Type.Object({
  compactionBehavior: ContextCompactionBehaviorSchema,
  warningThreshold: Type.Number({ minimum: 0.5, maximum: 0.99 }),
  dangerThreshold: Type.Number({ minimum: 0.5, maximum: 0.99 }),
  /** Where the warning reaches its strongest wording. It stops nothing; the name is stored data. */
  hardStopThreshold: Type.Number({ minimum: 0.5, maximum: 0.99 }),
  preferredSummaryModel: Type.String(),
  /** Retired: open tabs still send it, nothing reads it. The provider's own setting decides. */
  providerCompactionEnabled: Type.Optional(Type.Boolean()),
});

export type ContextSettings = Static<typeof ContextSettingsSchema>;

export const ChatAttachmentSchema = Type.Object({
  id: Type.String(),
  chatId: Type.String(),
  messageId: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  originalName: Type.String(),
  mimeType: Type.String(),
  sizeBytes: Type.Number(),
  kind: ChatAttachmentKindSchema,
  url: Type.String(),
  createdAt: Type.Number(),
});

export type ChatAttachment = Static<typeof ChatAttachmentSchema>;

/**
 * An image a tool or the image model produced, as the API sends it.
 *
 * Optional fields are omitted, never `null`: the repositories map an absent
 * column to `undefined`, which JSON drops.
 */
export const GeneratedImageArtifactSchema = Type.Object({
  id: Type.String(),
  chatId: Type.String(),
  messageId: Type.String(),
  prompt: Type.String(),
  imageUrl: Type.String(),
  createdAt: Type.Number(),
  toolCallId: Type.Optional(Type.String()),
  modelName: Type.Optional(Type.String()),
  generationTime: Type.Optional(Type.String()),
  metadata: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
});

export type GeneratedImageArtifact = Static<typeof GeneratedImageArtifactSchema>;

export const UploadChatAttachmentResponseSchema = Type.Object({
  attachment: ChatAttachmentSchema,
});

export type UploadChatAttachmentResponse = Static<typeof UploadChatAttachmentResponseSchema>;

export const CreateChatBodySchema = Type.Object({
  operationId: Type.Optional(OperationIdSchema),
  title: Type.String(),
  model: Type.Optional(Type.String()),
});

export type CreateChatBody = Static<typeof CreateChatBodySchema>;

export const GenerateChatTitleBodySchema = Type.Object({
  prompt: Type.String(),
  model: Type.String(),
});

export type GenerateChatTitleBody = Static<typeof GenerateChatTitleBodySchema>;

export const GenerateChatTitleResponseSchema = Type.Object({
  title: Type.String(),
});

export type GenerateChatTitleResponse = Static<typeof GenerateChatTitleResponseSchema>;

export const UpdateChatBodySchema = Type.Object({
  title: Type.Optional(Type.String()),
  model: Type.Optional(Type.String()),
  textModel: Type.Optional(Type.String()),
  imageModel: Type.Optional(Type.String()),
  runner: Type.Optional(ChatRunnerConfigurationSchema),
  runnerPermissions: Type.Optional(ChatRunnerPermissionsSchema),
  runnerModelSelection: Type.Optional(ChatRunnerModelSelectionSchema),
  workdir: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  environmentId: Type.Optional(Type.String({ minLength: 1 })),
  restrictToolsToWorkdir: Type.Optional(Type.Union([Type.Boolean(), Type.Null()])),
});

export type UpdateChatBody = Static<typeof UpdateChatBodySchema>;

export const CompactChatBodySchema = Type.Object({
  model: Type.Optional(Type.String()),
});

export type CompactChatBody = Static<typeof CompactChatBodySchema>;

export const SummarizeToNewChatBodySchema = Type.Object({
  model: Type.Optional(Type.String()),
});

export type SummarizeToNewChatBody = Static<typeof SummarizeToNewChatBodySchema>;

export const ContextCompactionResponseSchema = Type.Object({
  chatId: Type.String(),
  summaryMessageId: Type.String(),
  contextInfo: Type.Union([ContextInfoSchema, Type.Null()]),
});

export type ContextCompactionResponse = Static<typeof ContextCompactionResponseSchema>;

export const CreateMessageBodySchema = Type.Object({
  id: Type.String(),
  chatId: Type.String(),
  role: Type.Union([Type.Literal('user'), Type.Literal('ai')]),
  text: Type.String(),
  imageUrl: Type.Optional(Type.String()),
  referenceImage: Type.Optional(Type.String()),
  timestamp: Type.Number(),
  isGenerating: Type.Optional(Type.Boolean()),
  generationTime: Type.Optional(Type.String()),
  modelName: Type.Optional(Type.String()),
  styleParams: Type.Optional(Type.Array(Type.String())),
  interactionMode: Type.Optional(InteractionModeSchema),
});

export type CreateMessageBody = Static<typeof CreateMessageBodySchema>;

export const UpdateMessageBodySchema = Type.Object({
  text: Type.Optional(Type.String()),
  imageUrl: Type.Optional(Type.String()),
  isGenerating: Type.Optional(Type.Boolean()),
  generationTime: Type.Optional(Type.String()),
  modelName: Type.Optional(Type.String()),
  styleParams: Type.Optional(Type.Array(Type.String())),
});

export type UpdateMessageBody = Static<typeof UpdateMessageBodySchema>;

/**
 * Which end of a chat transcript a page is cut from.
 *
 * - `asc` (the default): the oldest rows first, then the rows after `cursor`.
 * - `desc`: the NEWEST rows first, then the rows before `cursor`.
 *
 * Rows inside a returned page are chronological (oldest first) in both
 * orders; the order picks which window of the transcript a page is.
 */
export const MessagesOrderSchema = Type.Union([Type.Literal('asc'), Type.Literal('desc')]);

export type MessagesOrder = Static<typeof MessagesOrderSchema>;

/** Query of `GET /api/chats/:id/messages`. */
export const ListChatMessagesQuerySchema = Type.Object({
  /**
   * Rows per page, 1 to `PAGE_LIMIT_MAX`; `PAGE_LIMIT_DEFAULT` when absent. A value outside
   * that range or not an integer is refused with a 422, like the other paged routes.
   */
  limit: Type.Optional(
    Type.Integer({ minimum: 1, maximum: PAGE_LIMIT_MAX, default: PAGE_LIMIT_DEFAULT })
  ),
  /**
   * The `nextCursor` of the previous page, passed back unchanged. The value is
   * opaque: it encodes the position of the row at the edge of that page facing
   * the rows not read yet. It names a position, not a direction, so it keeps
   * its meaning under either `order`. A bare timestamp from an older server is
   * still read as a best-effort position (after every row of that timestamp for
   * `asc`, before every row of it for `desc`); any other value that is not a
   * cursor this server issued is rejected with a 400.
   */
  cursor: Type.Optional(Type.String()),
  /** Which end the page is cut from. Omit it for `asc`, the behavior before this existed. */
  order: Type.Optional(MessagesOrderSchema),
});

export type ListChatMessagesQuery = Static<typeof ListChatMessagesQuerySchema>;
