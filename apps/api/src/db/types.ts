import type { ChatAttachmentKind } from '@mangostudio/shared/chat';
/**
 * Kysely database types for the MangoStudio SQLite schema.
 */
import type { OperationReceipt, OperationState } from '@mangostudio/shared/operations';
import type { InteractionMode } from '@mangostudio/shared/types';
import type { Generated, Insertable, Selectable, Updateable } from 'kysely';

interface ChatsTable {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  model: string | null;
  textModel: string | null;
  imageModel: string | null;
  runnerKind: Generated<string>;
  runnerAgentId: string | null;
  runnerTargetId: string | null;
  /** External permission axes. NULL means unchosen; the read path resolves it restrictively. */
  runnerPermissionLevel: string | null;
  runnerApprovalRouting: string | null;
  /** External model choice. NULL means unchosen; the read path drops it rather than substituting. */
  runnerModel: string | null;
  runnerEffort: string | null;
  workdir: string | null;
  /**
   * Folded title, workdir folder and runner label the chat list's `?q=` looks in
   * (`chatSearchKey`). Rewritten by `createChat` and `updateChat` whenever one of
   * those three changes; never set it from anywhere else.
   */
  searchText: Generated<string>;
  environmentId: Generated<string>;
  /** null = inherit workspace default; 0/1 stored as boolean override */
  restrictToolsToWorkdir: number | null;
  userId: string | null;
  lastProviderState: string | null;
  lastContextState: string | null;
}

interface EnvironmentsTable {
  id: string;
  userId: string;
  name: string;
  transportKind: string;
  configJson: string;
  toolchainRevision: Generated<string>;
  enabled: number;
  /** Whether install recipes may run on this machine. Off until someone says so. */
  allowInstalls: number;
  createdAt: number;
  updatedAt: number;
}

interface RuntimePairingTokensTable {
  /** Public selector half of the token; the secret half is only ever hashed. */
  id: string;
  userId: string;
  environmentId: string;
  /** SHA-256 hex digest of the secret half. */
  tokenHash: string;
  createdAt: number;
  lastSeenAt: number | null;
  revokedAt: number | null;
}

interface MessagesTable {
  id: string;
  chatId: string;
  role: 'user' | 'ai';
  text: string;
  imageUrl: string | null;
  referenceImage: string | null;
  timestamp: number;
  isGenerating: number;
  generationTime: string | null;
  modelName: string | null;
  styleParams: string | null;
  interactionMode: InteractionMode;
  parts: string | null; // JSON-serialized MessagePart[]
  providerState: string | null; // opaque provider continuity JSON
  /**
   * What history replays in place of `text`: an expanded slash command, a
   * first-turn rule file sent with the user prompt, or both. Never sent to clients.
   */
  expandedText: string | null;
}

interface MessageCheckpointDeltasTable {
  messageId: string;
  /** Order of application within the message; the writer counts up from 1. */
  seq: number;
  delta: string; // JSON-serialized CheckpointDelta
}

interface GeneratedImagesTable {
  id: string;
  userId: string;
  chatId: string;
  messageId: string;
  toolCallId: string | null;
  prompt: string;
  imageUrl: string;
  modelName: string | null;
  generationTime: string | null;
  createdAt: number;
  metadataJson: string | null;
}

interface ChatAttachmentsTable {
  id: string;
  userId: string;
  chatId: string;
  messageId: string | null;
  originalName: string;
  storedName: string;
  relativePath: string;
  url: string;
  mimeType: string;
  sizeBytes: number;
  kind: ChatAttachmentKind;
  createdAt: number;
  updatedAt: number;
}

interface SecretMetadataTable {
  id: string;
  name: string;
  provider: string;
  configured: number;
  source: 'bun-secrets' | 'environment' | 'config-file' | 'none';
  maskedSuffix: string | null;
  updatedAt: number;
  lastValidatedAt: number | null;
  lastValidationError: string | null;
  enabledModels: string;
  userId: string | null;
  baseUrl: string | null;
  /** Optional OpenAI Organization ID (only meaningful for provider === 'openai'). */
  organizationId: string | null;
  /** Optional OpenAI Project ID (only meaningful for provider === 'openai'). */
  projectId: string | null;
}

// Better Auth's kysely adapter reports supportsDates: false for sqlite, so date
// fields are written as ISO strings (value.toISOString()), not integers, despite
// the migration declaring these columns integer. SQLite type affinity preserves
// the text either way. See 006_auth_tables.ts and 035_api_keys.ts.
interface UserTable {
  id: string;
  name: string;
  email: string;
  emailVerified: number;
  image: string | null;
  createdAt: string;
  updatedAt: string;
}

interface SessionTable {
  id: string;
  expiresAt: string;
  token: string;
  createdAt: string;
  updatedAt: string;
  ipAddress: string | null;
  userAgent: string | null;
  userId: string;
}

interface AccountTable {
  id: string;
  accountId: string;
  providerId: string;
  userId: string;
  accessToken: string | null;
  refreshToken: string | null;
  idToken: string | null;
  accessTokenExpiresAt: string | null;
  refreshTokenExpiresAt: string | null;
  scope: string | null;
  password: string | null;
  createdAt: string;
  updatedAt: string;
}

interface VerificationTable {
  id: string;
  identifier: string;
  value: string;
  expiresAt: string;
  createdAt: string;
  updatedAt: string;
}

interface ApiKeyTable {
  id: string;
  configId: string;
  name: string | null;
  start: string | null;
  referenceId: string;
  prefix: string | null;
  key: string;
  refillInterval: number | null;
  refillAmount: number | null;
  lastRefillAt: string | null;
  enabled: number;
  rateLimitEnabled: number;
  rateLimitTimeWindow: number | null;
  rateLimitMax: number | null;
  requestCount: number;
  remaining: number | null;
  lastRequest: string | null;
  expiresAt: string | null;
  createdAt: string;
  updatedAt: string;
  permissions: string | null;
  metadata: string | null;
}

interface UserProviderSettingsTable {
  id: string;
  userId: string;
  provider: string;
  settingsJson: string;
  createdAt: number;
  updatedAt: number;
}

interface UserToolSettingsTable {
  id: string;
  userId: string;
  toolName: string;
  enabled: number;
  parametersJson: string;
  createdAt: number;
  updatedAt: number;
}

interface UserSkillSettingsTable {
  id: string;
  userId: string;
  /** Stable `<source>:<slug>` skill identity. */
  skillKey: string;
  enabled: number;
  createdAt: number;
  updatedAt: number;
}

interface UserAppSettingsTable {
  id: string;
  userId: string;
  settingsJson: string;
  createdAt: number;
  updatedAt: number;
}

interface UserAgentSettingsTable {
  id: string;
  userId: string;
  agentId: string;
  settingsJson: string;
  createdAt: number;
  updatedAt: number;
}

interface ConnectorUsageSamplesTable {
  id: string;
  /** ChatGPT account id — usage windows are account-scoped, not connector-scoped. */
  accountId: string;
  window: 'primary' | 'secondary';
  usedPercent: number;
  windowMinutes: number | null;
  resetsAt: number | null;
  sampledAt: number;
}

/** `none`: the server has no secret values, whatever a keychain that refused a removal still holds. */
export type McpSecretSlot = 'primary' | 'spare' | 'none';

interface McpServersTable {
  id: string;
  userId: string;
  /** Display name. */
  name: string;
  /** Per-user unique identifier; becomes the tool namespace prefix. */
  slug: string;
  transport: 'stdio' | 'http';
  /** Environment whose runtime hosts the session; `local` for the hub itself. */
  environmentId: string;
  /** stdio transport only. */
  command: string | null;
  argsJson: string; // JSON-serialized string[]
  /** Non-secret stdio child env; JSON-serialized Record<string, string>. */
  envJson: string;
  /** http transport only. */
  url: string | null;
  enabled: number;
  /** Per-request cap in ms; null falls back to the built-in default. */
  timeoutMs: number | null;
  /** Which keychain entry holds the secret values; see `mcp-secret-bundle.ts`. */
  secretSlot: Generated<McpSecretSlot>;
  createdAt: number;
  updatedAt: number;
}

interface FileCheckpointsTable {
  /** Rowid alias assigned by SQLite; ascending id is the message's mutation order. */
  id: Generated<number>;
  chatId: string;
  messageId: string;
  /** The environment whose filesystem these paths and hashes describe. */
  environmentId: string;
  path: string;
  op: string;
  beforeHash: string | null;
  afterHash: string | null;
  movedTo: string | null;
  blobKey: string | null;
  /**
   * POSIX permission bits before the mutation. NULL for a created path, on
   * Windows, and for rows from before the column or from an older runtime.
   */
  beforeMode: number | null;
  /**
   * Owner, group and access list before the mutation, in the runtime's own
   * notation. NULL for a file on Windows without a list of its own, and for rows
   * from before the column.
   */
  beforeOwner: string | null;
  createdAt: number;
  revertedAt: number | null;
  /** How the row was found; see `FileCheckpointRowSource`. */
  source: Generated<FileCheckpointRowSource>;
}

/**
 * `builtin`: a mutator snapshotted the path under its lock, so the row holds
 * exactly that call's change. `shell`: found by comparing the workspace before
 * and after an opted-in command, so it also holds anything else that changed
 * the path meanwhile.
 */
export type FileCheckpointRowSource = 'builtin' | 'shell';

/**
 * Classes of tool a message ran whose writes no `file_checkpoints` row
 * describes. One row per source, so recording one is an idempotent insert that
 * the concurrent tool calls of a turn cannot race each other over.
 */
interface MessageUncheckpointedSourcesTable {
  chatId: string;
  messageId: string;
  /** `UncheckpointedWriteSource`: `shell` | `mcp`. */
  source: string;
  createdAt: number;
}

/** A runtime write without a known outcome; see migration 080. */
interface MessagePendingWritesTable {
  id: string;
  chatId: string;
  messageId: string;
  /** `file` | `shell`. */
  source: string;
  /** JSON array of paths. */
  paths: string;
  createdAt: number;
}

interface EnvironmentInstallRunsTable {
  id: string;
  userId: string;
  /** Reserved profile scope; always `default` until profiles ship. */
  profileId: string;
  recipeId: string;
  /** JSON-serialized string[]. */
  argvJson: string;
  startedAt: number;
  finishedAt: number | null;
  exitCode: number | null;
  status: string;
  truncated: number;
}

interface LibraryDivergenceAcksTable {
  id: string;
  userId: string;
  /** Reserved profile scope; always `default` until profiles ship. */
  profileId: string;
  /** `<kind>:<slug>` — one acknowledgement per resource per user+profile. */
  resourceKey: string;
  /** Digest of the accepted hash set; a content change retires the row. */
  divergenceKey: string;
  /** JSON-serialized string[]. */
  contentHashesJson: string;
  acknowledgedAt: number;
}

/**
 * Listing index for backup sets that physically live on the runtime machines.
 *
 * A cache with exactly one honest failure mode: a machine that wiped its store
 * leaves rows here that degrade to "unavailable" until the hub can ask it again.
 * It is never the restore source — that is always the manifest on the machine.
 */
interface LibraryBackupsTable {
  id: string;
  userId: string;
  environmentId: string;
  /** Store-local id; unique only together with `userId` and `environmentId`. */
  backupId: string;
  createdAtMs: number;
  sizeBytes: number;
  pinned: number;
  /** `propagation` | `removal` | `unknown`, mirroring the on-machine manifest. */
  operation: string;
}

interface UserToolIdentitiesTable {
  id: string;
  userId: string;
  /** Reserved profile scope; always `default` until profiles ship. */
  profileId: string;
  /** `<kind>:<id>` — one override per tool per user+profile. */
  subjectKey: string;
  /** Null falls back to the product name, never to blank. */
  displayName: string | null;
  /** Stored uppercased; null falls back to the name-derived monogram. */
  monogram: string | null;
  /** `upload` | `url`; null means the avatar draws its monogram. */
  imageSource: string | null;
  /** Remote address for an `url` image, kept even once the bytes are cached. */
  imageUrl: string | null;
  /** Stored bytes relative to the tool-image directory; null when hotlinked. */
  imagePath: string | null;
  /** Type validated on write and pinned on serve; never re-sniffed from disk. */
  imageMimeType: string | null;
  createdAt: number;
  updatedAt: number;
}

interface ChatTodosTable {
  /** One row per chat; the list is always replaced wholesale. */
  chatId: string;
  userId: string;
  /** JSON-serialized TodoItem[]. */
  items: string;
  updatedAt: number;
}

interface ObservabilitySnapshotTable {
  id: string;
  snapshotJson: string;
  updatedAt: number;
}

/**
 * Server-owned continuation state for external-agent chats. Deliberately not
 * part of `ChatRunnerConfiguration`: a chat's runner is user-set, but which
 * vendor session it resumes is not, so no client request can write here. A
 * native session is only valid for one (user, environment, target, canonical
 * workspace, vendor account) tuple, which is why every part of that tuple is
 * a column rather than a field on `chats`.
 */
interface ExternalSessionContinuationsTable {
  /** Primary key; cascades on chat deletion, which is what reaps the row. */
  chatId: string;
  userId: string;
  environmentId: string;
  targetId: string;
  canonicalWorkspacePath: string;
  /**
   * Non-reversible digest of the vendor account identity, never the email:
   * continuation must be invalidated when the user switches accounts, and
   * that requires comparing identities without storing one.
   */
  vendorAccountFingerprint: string | null;
  /**
   * Non-reversible digest of the OS credential home the vendor reads from.
   *
   * One level below `vendorAccountFingerprint`, and not implied by it: a
   * container recreated with a fresh volume, or an SSH environment repointed at
   * another host, leaves the vendor account looking identical while the identity
   * behind the conversation has changed. Null on rows written before the column
   * existed, and on runtimes that attest nothing; both read as "not established".
   */
  credentialHomeFingerprint: string | null;
  runtimeSessionId: string;
  nativeSessionId: string;
  /** JSON, vendor-reported, display only. */
  effectiveConfiguration: string | null;
  updatedAt: number;
  /**
   * 1 while this chat's first open still has to resume strictly.
   *
   * Written only by adoption, which points a chat at a conversation the user
   * picked by name. Until the vendor confirms it resumed that conversation, a
   * fallback to a fresh session would silently hand over a different — empty —
   * one, so the flag survives a failed attempt and is cleared by a successful
   * resume, after which ordinary turn semantics apply.
   */
  pendingAdoption: Generated<number>;
  /**
   * 1 while this chat's stored conversation must not be resumed.
   *
   * Set when a turn on a harness that continues a killed turn on resume ended in a way that may
   * have killed the child (a stop, a dropped connection, a stream error, a hub restart). The
   * next open starts a new conversation instead; a turn that completes on the same native
   * session clears it.
   */
  unresumable: Generated<number>;
}

/**
 * Who currently holds a native vendor session.
 *
 * Keyed by the session rather than the chat: what must not happen twice is two
 * MangoStudio chats writing into one vendor transcript, whichever chats those
 * are. `expiresAt` keeps a hub that died holding a lease from making the
 * session permanently unadoptable.
 */
interface ExternalSessionAdoptionLeasesTable {
  environmentId: string;
  targetId: string;
  nativeSessionId: string;
  userId: string;
  chatId: string;
  acquiredAt: number;
  expiresAt: number;
}

/**
 * One user's acknowledgement of one vendor's third-party disclosure.
 *
 * Read on the authorization path, not the rendering path: a turn does not start
 * without a current row, whichever client asked for it.
 */
interface ExternalAgentDisclosuresTable {
  userId: string;
  targetId: string;
  disclosureVersion: number;
  /** Digest of text version, declared capabilities and resolved permission default. */
  contextFingerprint: string;
  acknowledgedAt: number;
}

/**
 * Discardable vendor account-quota cache. Keyed so two environments or two
 * vendor accounts never share a snapshot.
 */
interface ExternalAccountLimitsCacheTable {
  userId: string;
  environmentId: string;
  targetId: string;
  /** Empty string when the adapter reported no account fingerprint. */
  vendorAccountFingerprint: string;
  /** JSON: ExternalAccountLimits. */
  limitsJson: string;
  observedAtMs: number;
  updatedAt: number;
}

/** One deleted account, without naming it; see migration 074. */
interface AccountDeletionsTable {
  id: string;
  deletedAt: number;
}

/** What a deletion still has to remove outside the database; see migration 079. */
interface PendingRemovalsTable {
  id: string;
  createdAt: number;
  /** JSON names by kind (`Leftovers`). The row goes once everything is removed. */
  leftoversJson: string;
}

interface ActivityEventsTable {
  id: string;
  userId: string;
  /** An `ActivityEventKind`; stored as text so an unknown kind survives a downgrade. */
  kind: string;
  createdAt: number;
  chatId: string | null;
  workdir: string | null;
  environmentId: string | null;
  targetId: string | null;
  /** JSON: the kind-specific payload from `ActivityEventSchema`. */
  payloadJson: string;
}

/**
 * Which Node and Bun every process spawned on one environment runs with.
 *
 * No foreign key on `environmentId`: the Local environment is virtual
 * (`LOCAL_ENVIRONMENT_ID`) and never has a row in `environments`, exactly as
 * `external_account_limits_cache` and `external_agent_disclosures` already
 * key on `userId`/`environmentId` pairs without one.
 */
interface EnvironmentToolchainsTable {
  userId: string;
  environmentId: string;
  /** A `ToolchainChoice`: `'auto'` or an installation path. */
  nodeSelection: string;
  bunSelection: string;
  updatedAt: number;
}

/** Where one submission of an external turn stands; see migration 056. */
export type ExternalTurnAttemptState =
  'acceptance-unknown' | 'not-submitted' | 'accepted' | 'terminal' | 'unresolved';

/**
 * The hub's receipt for one submission of an external turn, written before
 * the request is sent. `messageId` is the logical operation; `id` is the
 * attempt.
 */
interface ExternalTurnAttemptsTable {
  id: string;
  messageId: string;
  chatId: string;
  userId: string;
  environmentId: string;
  sessionId: string;
  clientMessageId: string;
  /** sha256 of the exact serialized params sent; the params are never stored. */
  inputFingerprint: string;
  state: ExternalTurnAttemptState;
  nativeTurnId: string | null;
  terminalReason: string | null;
  createdAt: number;
  updatedAt: number;
}

/** Fingerprint-bound product receipts; result is serialized Chat JSON for creation only. */
export interface ProductOperationsTable {
  userId: string;
  operationId: string;
  kind: OperationReceipt['kind'];
  fingerprint: string;
  owner: string;
  state: OperationState;
  chatId: string | null;
  messageId: string | null;
  result: string | null;
  createdAt: number;
  expiresAt: number;
}

/** Root Kysely Database interface. */
export interface Database {
  product_operations: ProductOperationsTable;
  chats: ChatsTable;
  environments: EnvironmentsTable;
  runtime_pairing_tokens: RuntimePairingTokensTable;
  messages: MessagesTable;
  generated_images: GeneratedImagesTable;
  chat_attachments: ChatAttachmentsTable;
  secret_metadata: SecretMetadataTable;
  user: UserTable;
  session: SessionTable;
  account: AccountTable;
  verification: VerificationTable;
  apikey: ApiKeyTable;
  user_provider_settings: UserProviderSettingsTable;
  user_tool_settings: UserToolSettingsTable;
  user_skill_settings: UserSkillSettingsTable;
  user_app_settings: UserAppSettingsTable;
  user_agent_settings: UserAgentSettingsTable;
  mcp_servers: McpServersTable;
  chat_todos: ChatTodosTable;
  message_checkpoint_deltas: MessageCheckpointDeltasTable;
  file_checkpoints: FileCheckpointsTable;
  message_uncheckpointed_sources: MessageUncheckpointedSourcesTable;
  message_pending_writes: MessagePendingWritesTable;
  environment_install_runs: EnvironmentInstallRunsTable;
  library_divergence_acks: LibraryDivergenceAcksTable;
  library_backups: LibraryBackupsTable;
  user_tool_identities: UserToolIdentitiesTable;
  observability_snapshot: ObservabilitySnapshotTable;
  connector_usage_samples: ConnectorUsageSamplesTable;
  external_session_continuations: ExternalSessionContinuationsTable;
  external_turn_attempts: ExternalTurnAttemptsTable;
  external_session_adoption_leases: ExternalSessionAdoptionLeasesTable;
  external_agent_disclosures: ExternalAgentDisclosuresTable;
  external_account_limits_cache: ExternalAccountLimitsCacheTable;
  activity_events: ActivityEventsTable;
  account_deletions: AccountDeletionsTable;
  pending_removals: PendingRemovalsTable;
  environment_toolchains: EnvironmentToolchainsTable;
}

export type MessageSelect = Selectable<MessagesTable>;

export type GeneratedImageSelect = Selectable<GeneratedImagesTable>;

export type ChatAttachmentSelect = Selectable<ChatAttachmentsTable>;
export type ChatAttachmentInsert = Insertable<ChatAttachmentsTable>;

export type ExternalTurnAttemptSelect = Selectable<ExternalTurnAttemptsTable>;
export type ExternalTurnAttemptInsert = Insertable<ExternalTurnAttemptsTable>;
export type ExternalTurnAttemptUpdate = Updateable<ExternalTurnAttemptsTable>;

export type EnvironmentSelect = Selectable<EnvironmentsTable>;
export type EnvironmentInsert = Insertable<EnvironmentsTable>;
export type EnvironmentUpdate = Updateable<EnvironmentsTable>;

export type RuntimePairingTokenSelect = Selectable<RuntimePairingTokensTable>;
export type RuntimePairingTokenInsert = Insertable<RuntimePairingTokensTable>;
export type RuntimePairingTokenUpdate = Updateable<RuntimePairingTokensTable>;

export type UserProviderSettingsSelect = Selectable<UserProviderSettingsTable>;

export type UserToolSettingsSelect = Selectable<UserToolSettingsTable>;

export type UserAppSettingsSelect = Selectable<UserAppSettingsTable>;

export type UserAgentSettingsSelect = Selectable<UserAgentSettingsTable>;

export type McpServerSelect = Selectable<McpServersTable>;
export type McpServerInsert = Insertable<McpServersTable>;
export type McpServerUpdate = Updateable<McpServersTable>;

export type ChatTodoSelect = Selectable<ChatTodosTable>;
export type ChatTodoInsert = Insertable<ChatTodosTable>;

export type FileCheckpointSelect = Selectable<FileCheckpointsTable>;
export type FileCheckpointInsert = Insertable<FileCheckpointsTable>;

export type EnvironmentInstallRunSelect = Selectable<EnvironmentInstallRunsTable>;
export type EnvironmentInstallRunInsert = Insertable<EnvironmentInstallRunsTable>;

export type LibraryDivergenceAckSelect = Selectable<LibraryDivergenceAcksTable>;
export type LibraryDivergenceAckInsert = Insertable<LibraryDivergenceAcksTable>;

export type LibraryBackupSelect = Selectable<LibraryBackupsTable>;
export type LibraryBackupInsert = Insertable<LibraryBackupsTable>;

export type ToolIdentitySelect = Selectable<UserToolIdentitiesTable>;

export type ActivityEventSelect = Selectable<ActivityEventsTable>;
export type ActivityEventInsert = Insertable<ActivityEventsTable>;

export type EnvironmentToolchainSelect = Selectable<EnvironmentToolchainsTable>;
export type EnvironmentToolchainInsert = Insertable<EnvironmentToolchainsTable>;
export type EnvironmentToolchainUpdate = Updateable<EnvironmentToolchainsTable>;
