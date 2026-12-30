# Settings Architecture

MangoStudio has three independent settings layers, each with its own persistence, API, and frontend module.

## Settings Taxonomy

| Layer                 | What it controls                                                       | Persistence table        | Scope                      |
| --------------------- | ---------------------------------------------------------------------- | ------------------------ | -------------------------- |
| **App Settings**      | Generation defaults, prompt config, context behavior                   | `user_app_settings`      | One blob per user          |
| **Provider Settings** | Per-provider runtime config (reasoning effort, caching, output tokens) | `user_provider_settings` | One blob per user+provider |
| **Tool Settings**     | Per-tool enable/disable and parameter overrides                        | `user_tool_settings`     | One row per user+tool      |

## App Settings

Controls global preferences that apply across all providers and tools.

**Selected stored fields** (the complete contract is [`AppSettingsSchema`](../../apps/shared/src/app-settings/schemas.ts), with [defaults](../../apps/shared/src/app-settings/defaults.ts)):

| Field             | Type              | Default                |
| ----------------- | ----------------- | ---------------------- |
| `promptSettings`  | `PromptSettings`  | Default system prompts |
| `contextSettings` | `ContextSettings` | Compaction defaults    |

Theme and language are frontend preferences stored in browser `localStorage`, owned by `apps/frontend/src/hooks/use-theme.tsx` and `use-i18n.tsx`. They are outside `AppSettings`. Other stored groups include multi-agent, chat-title, workspace, Git, chat-display, external API, external-agent and profile settings; use the schema for their shapes.

`thinkingEnabled`, `reasoningEffort` and `maxToolIterations` are retired here: [provider settings](#runtime-settings-shape) hold them. `globalImageQuality` is retired too, because no image request read it: the `generate_image` tool's `defaultQuality` is the default that acts. `PUT` still accepts them from tabs opened before the change and stores nothing.

**API:**

```
GET  /api/settings/app    → Returns AppSettingsResponse (AppSettings + revision + libraryLocationDefaultsPending)
PUT  /api/settings/app    → Merges a patch and returns normalized AppSettingsResponse
```

Which library locations default to on is detected from the agent CLIs installed
on the hub's machine, and the first detection after a hub start can take
seconds. `GET` never waits for it: until a detected value exists it answers the
saved settings over static placeholder defaults with
`libraryLocationDefaultsPending: true`, and publishes an `app` settings
invalidation to each user it answered that way once detection lands. Clients
must not show or write back library-location enablement while the flag is set.
`PUT` always waits for detection, so its answer is never pending and a write
never stores the placeholder.

Settings are stored as a single JSON blob in the `settingsJson` column. On read, `normalizeAppSettings()` handles partial or malformed data by falling back to defaults for any missing or invalid fields.

**The PUT body is a patch, not a snapshot.** Every field is optional; the server
overlays what arrives on the row it already holds, then normalizes. Two things
follow, and both are the point: a client survives every field the schema grows
later instead of being rejected for omitting one it has never heard of, and clients avoid sending unrelated fields. This patch shape does not guarantee
atomic concurrent read/merge/write operations by itself. The repository uses
compare-and-swap on the exact JSON it read, with a fresh private write version
on every save (not `updatedAt`). Concurrent creation uses insert-or-do-nothing;
updates only replace the matching row. A loser returns HTTP 409 with the shared
`ApiErrorResponse` code `CONFLICT`, and does not publish a settings invalidation.
The frontend reports the failed save and fetches current settings; the next
user action rebuilds only its intended patch. It never automatically replays a
stale onboarding or library subtree. A failed refresh keeps the cache
invalidated: onboarding and location writers must read successfully before
building another patch, while auto-save rejects edits and starts another read.
An awaited save also rejects instead of allowing a consent-gated action to
continue without a confirmed write. Queued auto-save bursts based on the
rejected snapshot are discarded and reported as failed.

Every response includes an opaque `revision` entity tag. A client sends it
unchanged as the `If-Match` header when saving an edit built from that snapshot.
The server checks that revision before merging and retains the JSON
compare-and-swap check during the write. A stale client snapshot returns the
same HTTP 409 `CONFLICT`, even when its repository read starts after the winning
write. Reads never create a row or change its revision; every successful write
rotates the revision, including writes that leave preferences unchanged.

The frontend retains the snapshot revision through optimistic edits and queued
auto-save bursts, and carries the revision returned by a confirmed save into
later edits. It does not relabel an older draft with a newer cache revision.
Clients that omit `If-Match` retain the repository concurrency guarantee and
must handle 409 by fetching current settings and rebuilding their edit.

The rule, in full:

- an omitted key keeps whatever is stored;
- a supplied field replaces what was stored under it, whole. An optional member
  the patch leaves out is a clear, not an omission — which is how "the machine
  changed, forget that folder" is said at all;
- arrays replace for the same reason — merging by index would make "remove the
  second rule" inexpressible;
- only the containers _above_ those fields merge: `profileSettings` and one
  profile's entry, whose children have different owners;
- `null` on a key that admits it resets that subtree to its default. That is how
  a whole subtree is cleared, and it works because normalization runs _after_
  the merge.

The unit of a patch is a whole top-level field: send `contextSettings` and you
send all of it, and half a subtree is rejected rather than backfilled with
defaults. A field is addressable more finely only where its parts are
independently owned — `profileSettings.<id>.libraryLocations` and `.onboarding`
are written by different screens, so each is optional on its own.

`appSettingsPatchExcludingProfiles`, `libraryLocationsPatch` and
`onboardingPatch` (`@mangostudio/shared/app-settings`) build the three patches
the frontend sends.

### Prompt Settings (sub-object)

Controls system prompts and rule file configuration:

- `textSystemPrompt` — System prompt for text generation.
- `imageSystemPrompt` — Instructions sent with every image the `generate_image` tool makes, before the image's own prompt.
- `agentsMd` — Content from `AGENTS.md` used as prompt injection.
- `claudeMd` — Content from `CLAUDE.md` used as prompt injection.
- `customRules` — User-defined rule files with path, enabled state, injection role, and send frequency.

In a text chat the base is the selected agent's own system prompt. The built-in Default agent
uses `textSystemPrompt` while its own prompt is empty. It is read on every turn, so a change
reaches the next message, whatever else was saved on the agent. A prompt written on the Default
agent replaces `textSystemPrompt` until it is cleared, and the Prompts page says so. The agent
endpoints return only the agent's own prompt: an empty `systemPrompt` on `default` means it
follows the setting. No other agent uses `textSystemPrompt`.

Versions before this rule copied `textSystemPrompt` into the Default agent whenever the agent was
saved. Such a copy counts as the agent's own prompt; clear it once to follow the setting again.

The enabled rule files are added to whichever agent runs the chat. A rule sent in the system
prompt goes with every message: a system prompt is not part of the history, so its send frequency
is not used and the page does not offer it. A rule sent as a user message can be sent every time
or only with the first prompt, which the history then replays. "First prompt" means the first user
message of the chat, image requests included, and again the first one after a compaction, which
drops the earlier messages from the history.

A custom rule's path must be absolute or start with `~`, and name a readable `.md` file. The path
is saved either way; the Prompts page shows why the hub cannot use it, from
`POST /api/settings/rule-files/preview`, once the field is left.

Rule files are not added to:

- external agents (Claude Code, Codex and the others), which read their own instruction files;
- subagents, which get their own prompt and the task the main agent wrote for them;
- `POST /api/respond`, which takes no `promptSettings`.

### Context Settings (sub-object)

Controls context window behavior:

See [Context Settings](../architecture/context-compaction.md#context-settings-user-configurable) for the current fields and defaults.

## Provider Settings

Controls per-provider runtime behavior. Each provider has a policy that defines which settings are applicable.

**API:**

```
GET  /api/settings/providers              → List of all provider descriptors
GET  /api/settings/providers/:provider    → Single provider descriptor
PUT  /api/settings/providers/:provider    → Update provider settings
```

### Provider Settings Policy

Each provider type has a hardcoded policy in `provider-settings-policy.ts`:

These flags describe MangoStudio configuration support, not all vendor-side behavior. Cursor is deprecated and retained only for existing settings; execution and new setup are closed.

| Provider            | Thinking toggle | Prompt caching | Tools | Structured output |
| ------------------- | --------------- | -------------- | ----- | ----------------- |
| Gemini              | Yes             | Yes            | Yes   | Yes               |
| OpenAI              | Yes             | Yes            | Yes   | Yes               |
| OpenAI-compatible   | No              | No             | Yes   | Yes               |
| Anthropic           | Yes             | Yes            | Yes   | No                |
| DeepSeek            | Yes             | Yes            | Yes   | No                |
| Cursor (deprecated) | Yes             | No             | Yes   | No                |
| ChatGPT             | Yes             | No             | Yes   | No                |

`promptCachePreferences` lists the cache choices a request can carry out, and the settings page offers only those:

| Provider  | Choices                        | What is sent                                                                                                      |
| --------- | ------------------------------ | ----------------------------------------------------------------------------------------------------------------- |
| Anthropic | `auto`, `stable-prefix`, `off` | `cache_control` on the system prompt, tools and conversation; on the first two only; on nothing                   |
| OpenAI    | `auto`, `off`                  | `off` sends `prompt_cache_options.mode: 'explicit'` with no breakpoint from GPT-5.6 on; older models always cache |
| Others    | none                           | Nothing. Gemini documents a `cache_control` opt-out that takes effect on 2027-01-12                               |

Settings are normalized against the provider policy on every read and write. For example, Anthropic will always return `structuredOutputSupported: false` regardless of saved data.

### Runtime Settings Shape

Use the schema-derived `ProviderRuntimeSettings` from `@mangostudio/shared/provider-settings`; the canonical [schema](../../apps/shared/src/provider-settings/schemas.ts) includes required `provider`, `thinkingEnabled`, `reasoningEffort`, `maxToolIterations` and `providerCompactionEnabled`, and optional `maxOutputTokens`, `promptCachePreference` (`auto` / `stable-prefix` / `off`) and `parallelToolCallsEnabled`. The hub fills the required ones with defaults, so every response has them; a `PUT` body may leave out any field, which keeps the stored value. `maxOutputTokens: null` removes the limit.

The descriptor says which of these a provider's requests carry, and the provider's page shows only those:

| Field                       | Sent for                                | Descriptor flag               |
| --------------------------- | --------------------------------------- | ----------------------------- |
| `reasoningEffort`           | every provider but OpenAI-compatible    | `reasoningEffortSupported`    |
| `parallelToolCallsEnabled`  | OpenAI and ChatGPT (Responses protocol) | `parallelToolCallsSupported`  |
| `providerCompactionEnabled` | OpenAI                                  | `providerCompactionSupported` |

`maxOutputTokens` is sent with each agent turn. For Anthropic it covers thinking as well: the thinking budget takes at most half of the limit, and thinking is left out under 2048. ChatGPT takes no limit, so its descriptor has `maxOutputTokensLimit: null` and the settings page hides the field.

A turn takes thinking, reasoning effort and the tool iteration limit from the first of these that sets a value:

1. The selected agent, when the user saved a value on it.
2. The request (`thinkingEnabled`, `reasoningEffort`, `maxToolIterations`).
3. The provider's setting.

A built-in agent nobody saved carries none of the three. The other fields, provider compaction included, come from the provider's setting. `buildGenerationConfig()` turns the result into the provider call options for streamed turns, `/api/respond` and subagents.

Without a saved value, thinking is off for every provider, provider compaction is on and a turn may take 1,000 tool iterations. The default effort is `medium`, or `high` for DeepSeek.

Migration `072_carry_app_turn_settings_to_providers` moved the retired app-level values here. A provider with no saved settings received the values that differed from the defaults. Where the provider had saved settings, thinking and compaction stayed on only if both places had them on, and the lower iteration limit was kept. The app-level effort replaced a provider effort that was at its default or higher.

The built-in agents may use every tool until the user unticks one; see
[tool namespacing and per-agent allowlists](../reference/mcp.md#tool-namespacing-and-per-agent-allowlists).

## Tool Settings

Controls which tools are enabled and their parameter values per user.

**API:**

```
GET  /api/settings/tools              → List all tool descriptors with settings
PUT  /api/settings/tools/:toolName    → Update a tool's settings
```

Each tool row has a dedicated `enabled` column (integer 0/1) and a `parametersJson` blob. Settings are validated against each tool's `parameterDescriptors` at write time — invalid values return HTTP 422.

### Parameter Descriptors

Each tool declares its configurable parameters:

```typescript
interface ToolParameterDescriptor {
  name: string;
  label: string;
  description?: string;
  type: 'string' | 'number' | 'boolean' | 'select' | 'string_list' | 'path_list';
  required: boolean;
  defaultValue?: string | number | boolean | string[] | PathListItem[];
  min?: number;
  max?: number;
  options?: Array<{ value: string; label: string }>;
  modelType?: 'image'; // for catalog-backed model selectors
}

interface PathListItem {
  path: string;
  enabled: boolean;
}
```

## Settings Flow

```
Frontend Component
    │
    ▼
Hook (TanStack Query: useQuery / useMutation)
    │
    ▼
Eden Treaty Client (typed API calls)
    │
    ▼
Elysia Route (auth + TypeBox validation)
    │
    ▼
Application Service
    ├─ Validate (ownership, policy constraints)
    ├─ Normalize (merge with defaults, clamp values)
    ├─ Repository (Kysely upsert)
    │
    ▼
Response (typed via shared contracts)
```

All settings queries use 30-second `staleTime` in TanStack Query. Mutations auto-invalidate their respective list queries on success.

## The same form in two tabs

A saved change is announced to the user's other tabs, which refetch that section whichever page they
are on. An open chat offers a new agent, and drops a model that was switched off, without a reload.

- **Agents and MCP servers** save the whole form, so a save names the `revision` it was made on and
  the hub refuses an old one with 409 `CONFLICT`. A form with nothing unsaved shows the newer version.
  A form with edits keeps them and offers two ways out: keep the edited fields over the newer
  version, or load the newer version.
- **Provider and tool settings** save by themselves and have no save button to refuse. They send only
  the fields the user edited, and the hub merges them, so tabs that edit different fields both keep
  their change. When both edit the same field, the last save wins.
- **Connectors** and their enabled models are announced too, and other tabs read the model list again.
- **Skills** have one switch per skill. A skill switch is not announced to other tabs.

## Migration: localStorage → Database

App settings were originally persisted in the browser's `localStorage` via `useGlobalSettings()`. PR #210 migrated them to a database-backed API:

1. **Shared contracts** — New `app-settings` module with TypeBox schemas and defaults.
2. **API module** — `app-settings` HTTP routes + application service + repository, migration 018.
3. **Frontend migration** — `useGlobalSettings()` refactored from `localStorage` reads/writes to TanStack Query backed by the API.

Provider and tool settings were always database-backed from their introduction (PRs #181, #186, #187).

## Adding a New Setting

For a preference of the account (app settings):

1. Add the field to `apps/shared/src/app-settings/schemas.ts` and its default to `defaults.ts`. The API
   stores the settings as one document, so its route, service and repository need no change.
2. Add the setter to `apps/frontend/src/hooks/use-global-settings.ts` and the row to the settings page.
3. Add the row's text to every language in `apps/shared/src/i18n/`.
4. If the setting affects behavior at generation time, wire it into the appropriate service (e.g., `resolve-turn-context.ts`, which every text turn goes through).
