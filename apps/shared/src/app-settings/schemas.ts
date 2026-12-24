import Type, { type Static } from 'typebox';

import {
  MAX_SUBAGENT_CALLS_MAX,
  MAX_SUBAGENT_CALLS_MIN,
  MAX_TOOL_ITERATIONS_MAX,
  MAX_TOOL_ITERATIONS_MIN,
  SUBAGENT_MAX_TURNS_MAX,
  SUBAGENT_MAX_TURNS_MIN,
} from '../agentic-limits';
import { ContextSettingsSchema } from '../chat';
import { CHAT_TITLE_PROMPT_LENGTH_MAX, CHAT_TITLE_PROMPT_LENGTH_MIN } from '../chat/title';
import { ExternalAgentSettingsSchema } from '../external-agents/disclosure';
import {
  COMMIT_MESSAGE_MAX_DIFF_KB_MAX,
  COMMIT_MESSAGE_MAX_DIFF_KB_MIN,
} from '../git/commit-message';
import { LibraryLocationIdSchema, LibraryScopeSchema } from '../library/choices';
import { OnboardingStateSchema } from '../onboarding/schemas';
import { ProfileIdSchema } from '../profiles';
import { PromptSettingsSchema } from '../prompt-rules';
import { ReasoningEffortSchema } from '../provider-settings';
import { REALTIME_WRITER_ID_HEADER } from '../realtime/schemas';
import { WorkspaceSettingsSchema } from '../workspaces';

export const ImageQualitySchema = Type.Union([
  Type.Literal('512px'),
  Type.Literal('1K'),
  Type.Literal('2K'),
  Type.Literal('4K'),
]);

export const ChatTitleSettingsSchema = Type.Object({
  autoRenameEnabled: Type.Boolean(),
  strategy: Type.Union([Type.Literal('prompt_prefix'), Type.Literal('model')]),
  promptPrefixLength: Type.Integer({
    minimum: CHAT_TITLE_PROMPT_LENGTH_MIN,
    maximum: CHAT_TITLE_PROMPT_LENGTH_MAX,
  }),
  preferredModel: Type.String(),
});

export const MultiAgentSettingsSchema = Type.Object({
  enabled: Type.Boolean(),
  /** Whether the chat shows a card for each sub-agent run. The runs are stored either way. */
  traceVisibility: Type.Union([Type.Literal('on'), Type.Literal('off')]),
  maxDepth: Type.Integer({ minimum: 0, maximum: 3 }),
  maxSubagentCalls: Type.Integer({
    minimum: MAX_SUBAGENT_CALLS_MIN,
    maximum: MAX_SUBAGENT_CALLS_MAX,
  }),
  timeoutMs: Type.Integer({ minimum: 1_000, maximum: 3_600_000 }),
  defaultMaxTurns: Type.Integer({
    minimum: SUBAGENT_MAX_TURNS_MIN,
    maximum: SUBAGENT_MAX_TURNS_MAX,
  }),
});

/** Enablement map for the code-defined locations the library scanner may read. */
const LibraryLocationTogglesSchema = Type.Record(LibraryLocationIdSchema, Type.Boolean());

/**
 * Per-scope enablement. Nested rather than flat because a flat map cannot say
 * "workspace skills on, home skills off" without forking the location id space,
 * and the id space is the one thing scope must stay orthogonal to.
 *
 * `workspace` is present and empty in v1: no location resolves under it yet.
 */
export const LibraryLocationSettingsSchema = Type.Record(
  LibraryScopeSchema,
  LibraryLocationTogglesSchema
);

/** PUT bodies may predate the workspace scope or use a flat home map; normalize before persisting. */
const LibraryLocationSettingsPutSchema = Type.Union([
  LibraryLocationSettingsSchema,
  Type.Object({
    home: LibraryLocationTogglesSchema,
    workspace: Type.Optional(LibraryLocationTogglesSchema),
  }),
  LibraryLocationTogglesSchema,
]);

/**
 * Per-profile settings overlay. Named `profileSettings` rather than `profiles`
 * because it holds settings scoped *by* profile, not profile definitions —
 * there is no profile entity yet.
 */
export const ProfileScopedSettingsSchema = Type.Object({
  libraryLocations: LibraryLocationSettingsSchema,
  /**
   * First-run progress. Profile-scoped rather than global because it is a
   * record of what *this person* has answered, and a second profile would
   * answer for itself.
   */
  onboarding: OnboardingStateSchema,
});

const ProfileScopedSettingsPutSchema = Type.Object({
  libraryLocations: Type.Optional(LibraryLocationSettingsPutSchema),
  // `null` is the defined clear: it resets progress to "never started", which
  // is what "Run setup again" asks for. Omission means "leave it alone".
  onboarding: Type.Optional(Type.Union([OnboardingStateSchema, Type.Null()])),
});

export const ProfileSettingsMapSchema = Type.Record(ProfileIdSchema, ProfileScopedSettingsSchema);

const ProfileSettingsMapPutSchema = Type.Record(ProfileIdSchema, ProfileScopedSettingsPutSchema);

export const DiffPreviewModeSchema = Type.Union([
  Type.Literal('expanded'),
  Type.Literal('collapsed'),
  Type.Literal('collapse_older'),
]);

export const ChatDisplaySettingsSchema = Type.Object({
  diffPreviewsEnabled: Type.Boolean(),
  diffPreviewMode: DiffPreviewModeSchema,
});

export const CommitMessageSettingsSchema = Type.Object({
  preferredModel: Type.String(),
  systemPrompt: Type.String({ minLength: 1 }),
  maxDiffKb: Type.Integer({
    minimum: COMMIT_MESSAGE_MAX_DIFF_KB_MIN,
    maximum: COMMIT_MESSAGE_MAX_DIFF_KB_MAX,
  }),
});

export const GitSettingsSchema = Type.Object({
  signCommits: Type.Boolean(),
  signOff: Type.Boolean(),
  commitMessage: CommitMessageSettingsSchema,
});

/** Off by default: the external HTTP API surface is opt-in per user. */
export const ExternalApiSettingsSchema = Type.Object({
  enabled: Type.Boolean(),
});

/**
 * `externalAgentSettings` as a PUT accepts it. `workspaceTrust` is server-owned
 * (the trust and revoke endpoints write it), so a body may carry it, because
 * clients echo the whole object, or omit it; either way the stored grants win.
 */
const ExternalAgentSettingsPutSchema = Type.Object({
  ...ExternalAgentSettingsSchema.properties,
  workspaceTrust: Type.Optional(ExternalAgentSettingsSchema.properties.workspaceTrust),
});

const AppSettingsFieldsSchema = {
  promptSettings: PromptSettingsSchema,
  globalImageQuality: ImageQualitySchema,
  multiAgentSettings: MultiAgentSettingsSchema,
  contextSettings: ContextSettingsSchema,
  chatTitleSettings: ChatTitleSettingsSchema,
  workspaceSettings: WorkspaceSettingsSchema,
  gitSettings: GitSettingsSchema,
  chatDisplaySettings: ChatDisplaySettingsSchema,
  externalApiSettings: ExternalApiSettingsSchema,
  externalAgentSettings: ExternalAgentSettingsSchema,
} as const;

/**
 * Fields no turn reads any more: the agent, the request and the provider's
 * setting decide them. A tab opened before they were removed still sends all
 * three with every save, so the body accepts them and nothing stores them.
 */
const RetiredAppSettingsFieldsSchema = {
  thinkingEnabled: Type.Boolean(),
  reasoningEffort: ReasoningEffortSchema,
  maxToolIterations: Type.Integer({
    minimum: MAX_TOOL_ITERATIONS_MIN,
    maximum: MAX_TOOL_ITERATIONS_MAX,
  }),
} as const;

export const AppSettingsSchema = Type.Object({
  ...AppSettingsFieldsSchema,
  profileSettings: ProfileSettingsMapSchema,
});

/**
 * What `GET` and `PUT /api/settings/app` answer: the settings, their opaque stored revision, and whether
 * library-location defaults in them are real yet.
 *
 * Which locations default to on is detected from the agent CLIs installed on
 * the hub's machine, and the very first detection after a hub start can take
 * seconds. The read answers without waiting for it, so while
 * `libraryLocationDefaultsPending` is true every library location the user
 * never set explicitly carries a static placeholder, not a detected value.
 * Clients must not show those as real nor write them back; the server
 * publishes an `app` settings invalidation once detection lands. A `PUT`
 * always waits for detection, so its answer is never pending.
 *
 * Response metadata stays out of `AppSettingsSchema`: the flag and revision
 * describe this answer, not stored preferences, and never belong in a PUT body.
 */
export const AppSettingsResponseSchema = Type.Object({
  ...AppSettingsSchema.properties,
  libraryLocationDefaultsPending: Type.Boolean(),
  /** Opaque entity tag for the stored snapshot; send unchanged as If-Match. */
  revision: Type.String({ minLength: 1 }),
});

/**
 * A settings *patch*, not a snapshot.
 *
 * Every field is optional and the server merges what arrives over what it
 * already stores (see `mergeAppSettingsPatch`), so a client sends the edit it
 * made rather than round-tripping the whole object. Two things follow, and both
 * are the point:
 *
 * - a hand-built client survives every field this schema grows later, instead
 *   of being rejected for omitting one it has never heard of;
 * - two writers editing different settings stop overwriting each other, because
 *   neither one carries the other's field at all.
 *
 * Clearing is explicit, never implicit: omitting a key preserves it, and `null`
 * on a key that admits it resets that subtree to its default.
 *
 * The unit of a patch is a whole top-level field: send `contextSettings` and
 * you send all of it. A field is addressable more finely only where its parts
 * are independently owned — `profileSettings.<id>.libraryLocations` and
 * `.onboarding` are written by different surfaces, so each is optional on its
 * own. Half a subtree is rejected rather than backfilled with defaults, so a
 * client can never reset a sibling setting it did not mean to touch.
 */
export const AppSettingsPutBodySchema = Type.Partial(
  Type.Object({
    ...AppSettingsFieldsSchema,
    ...RetiredAppSettingsFieldsSchema,
    externalAgentSettings: ExternalAgentSettingsPutSchema,
    profileSettings: ProfileSettingsMapPutSchema,
  })
);

/**
 * Optional headers on a settings patch: the precondition for one built from a
 * prior response, and the writing tab's id, which the hub echoes on the
 * realtime invalidation so that tab can recognise its own write.
 *
 * The writer id is deliberately a bare string here: a malformed one must cost
 * the tab a redundant refetch, never a rejected save. The hub drops it from the
 * event instead (see `RealtimeWriterIdSchema`).
 */
export const AppSettingsPutHeadersSchema = Type.Object({
  'if-match': Type.Optional(Type.String()),
  [REALTIME_WRITER_ID_HEADER]: Type.Optional(Type.String()),
});

export type ImageQuality = Static<typeof ImageQualitySchema>;
export type DiffPreviewMode = Static<typeof DiffPreviewModeSchema>;
export type ChatDisplaySettings = Static<typeof ChatDisplaySettingsSchema>;
export type ChatTitleSettings = Static<typeof ChatTitleSettingsSchema>;
export type ChatTitleStrategy = ChatTitleSettings['strategy'];
export type MultiAgentSettings = Static<typeof MultiAgentSettingsSchema>;
export type LibraryLocationToggles = Static<typeof LibraryLocationTogglesSchema>;
export type LibraryLocationSettings = Static<typeof LibraryLocationSettingsSchema>;
export type ProfileScopedSettings = Static<typeof ProfileScopedSettingsSchema>;
export type ProfileSettingsMap = Static<typeof ProfileSettingsMapSchema>;
export type CommitMessageSettings = Static<typeof CommitMessageSettingsSchema>;
export type GitSettings = Static<typeof GitSettingsSchema>;
export type ExternalApiSettings = Static<typeof ExternalApiSettingsSchema>;
export type AppSettings = Static<typeof AppSettingsSchema>;
export type AppSettingsResponse = Static<typeof AppSettingsResponseSchema>;
export type AppSettingsPutHeaders = Static<typeof AppSettingsPutHeadersSchema>;
export type AppSettingsPutBody = Static<typeof AppSettingsPutBodySchema>;
