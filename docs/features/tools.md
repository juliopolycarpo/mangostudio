# Tools System

MangoStudio supports provider-agnostic tool calling during chat turns. Models can call tools, the system executes them, and results are fed back to the model in a loop.

## Architecture

```
HTTP Layer (tool-settings-routes.ts)
    │
Application Layer (tool-settings-service.ts)
    │── uses ──→ Registry (registry.ts)
    │── uses ──→ Settings Policy (settings-policy.ts)
    │── uses ──→ Repository (tool-settings-repository.ts)
                    │
                DB: user_tool_settings
                    │
Startup (app.ts → registerApplicationServices())
    │── calls ──→ registerTools() (register-tools.ts)
    │── calls ──→ each builtin register() → Registry (registry.ts)
    │
Tools Layer (types.ts + registry.ts)
    │
Provider Layer (tool-mapper.ts) ──→ Provider-specific wire formats
```

## Tool Lifecycle

1. **Registration** — `app.ts` calls `registerApplicationServices()`, which calls `registerTools()`. That registrar explicitly invokes each builtin module’s exported `register()` function, which calls `registerTool()`. Importing a builtin alone does not register it.
2. **Capability resolution** — At chat time, `resolveAgentRuntime()` loads saved tool settings and calls `resolveToolCandidates()` with the registered tools, agent profile, and selected runtime manifest. Effective settings merge defaults with saved values, and `effectiveToolDefinitions()` returns the exposed `ToolDefinition[]`.
3. **Wire format mapping** — `tool-mapper.ts` converts `ToolDefinition[]` to provider-specific format (OpenAI function tools, Gemini function declarations, etc.).
4. **Model calls tool** — The provider streams `tool_call_started` / `tool_call_arguments_delta` / `tool_call_completed` events.
5. **Execution** — `executeTool()` looks up the tool, checks it is enabled for the user, merges settings, and runs the executor.
6. **Result feeding** — Tool results are serialized and fed back to the model in the next loop iteration.
7. **Loop iteration** — Steps 4–6 repeat until the model produces a text response or the max iteration limit is reached.

## Core Types

### ToolDefinition

```typescript
interface ToolDefinition {
  name: string;
  description: string;
  parameters: JsonSchema; // JSON Schema for the tool's arguments
}
```

### RegisteredTool

```typescript
interface RegisteredTool {
  definition: ToolDefinition;
  buildDefinition?: (settings: EffectiveToolSettings) => ToolDefinition;
  settings: ToolSettingsMetadata;
  execute: (args: unknown, context: ToolContext) => Promise<unknown>;
}
```

### ToolSettingsMetadata

```typescript
interface ToolSettingsMetadata {
  title: string;
  description: string;
  category: 'system' | 'image' | 'interaction';
  enabledByDefault: boolean;
  canDisable: boolean;
  defaultParameters: Record<string, unknown>;
  parameterDescriptors: ToolParameterDescriptor[];
}
```

The title, the description and the parameter texts here are English, and the settings pages use them
only for a tool they have no text for. The text a reader sees is in `settings.tools` of the
[dictionaries](../architecture/i18n.md): `builtin` by tool name, `parameters` by parameter name, and
`parametersOf` for a parameter that means something else on one tool. `tool-texts.test.ts` fails
when a registered tool or parameter has no text. The model reads `definition`, which stays English.

## Built-in Tools

The sections below are selected examples, not an exhaustive schema reference. The
[startup registrar](../../apps/api/src/services/tools/register-tools.ts) owns the bundled
registrations; each [builtin module](../../apps/api/src/services/tools/builtin/) owns its schema,
settings, and executor. A registration function can register several tools, as `todo.ts` does.

| Family                      | Representative tool names                                                                            | Purpose                                                    |
| --------------------------- | ---------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| Images and time             | `generate_image`, `get_current_datetime`                                                             | Generate images or report the current time                 |
| Filesystem reads and search | `read_file`, `list_directory`, `glob`, `grep`                                                        | Inspect files and find paths or text                       |
| Filesystem mutations        | `write_file`, `edit_file`, `replace_range`, `apply_patch`, `create_file`, `delete_file`, `move_file` | Create, change, remove, or move files                      |
| Shells                      | `bash`, `zsh`, `powershell`                                                                          | Run commands through an available runtime shell            |
| Delegation and skills       | `delegate_to_agent`, `skill`                                                                         | Delegate bounded work or load installed skill instructions |
| User interaction and tasks  | `ask_user_question`, `todo_write`, `todo_read`                                                       | Present questions or maintain the chat’s task list         |

Registration makes a tool discoverable in the registry and tool settings; it does not promise
that every model turn can call it. Agent tool allowlists and user settings filter exposure.
Runtime-backed tools also declare `requiredCapabilities` (such as `fsRead`, `fsWrite`, or `shell`),
and the selected environment’s capability manifest can withhold them when that machine denies
consent. Shell definitions additionally require the corresponding interpreter in the manifest;
shells are disabled in user settings by default. Delegation has its own turn eligibility check.
See [capability resolution](../../apps/api/src/modules/generation/application/resolve-capability-candidates.ts)
and [delegation availability](../../apps/api/src/modules/generation/application/delegate-tool-availability.ts).

Chats can bind a working directory on the selected runtime environment. Filesystem tools
resolve relative `path` / `cwd` arguments against that directory, and the agent system prompt
announces it. `read_file` requires an explicit `path`; `list_directory` and `grep` default an
omitted `path` to the bound directory. Without a bound working directory, provide an absolute
path because missing or relative paths are rejected. `glob` uses
the bound directory when `cwd` is omitted; when none is bound, it requires an absolute `cwd`. Shells also
use the bound directory when `cwd` is omitted; without one, they leave `cwd` to the selected
runtime’s default. The API host’s working directory is not a fallback for a remote environment.
When restriction is enabled, path containment policy applies to routed tools. See the
[path resolver](../../apps/api/src/services/tools/builtin/_fs-utils.ts) and
[glob cwd resolver](../../apps/api/src/services/tools/builtin/glob.ts).

**The path convention runs both ways: a path a tool reports can be passed back
into another tool and reach the same file.** Every path in a result list —
`grep.matches[].file`, `glob.matches[]` — is relative to the chat working
directory, not to the search root the call named. Two cases report an absolute
path instead, because a relative one would be worse than verbose: a chat with no
working directory bound, and a match that lands outside the working directory.
`glob`'s `absolute` setting stays the explicit opt-out and keeps meaning "give me
absolute paths". Echoed inputs (`grep.path`, `glob.cwd`) are not results and are
returned as given or as resolved.

### `generate_image`

Creates one or more images via image generation models during a text chat turn.

- **Tool name:** `generate_image`
- **Category:** `image`
- **Parameters:** `prompt` (required), `count` (1 up to `maxImagesPerCall`), `model`, and `quality` only while `letAiDecideQuality` is on
- **Settings:** `timeoutSeconds` (5s–1200s, default 600s), `maxImagesPerCall`, `defaultQuality`, `defaultModel`, `letAiDecideQuality`
- **Execution:** Plans images via `createGenerateImageToolPlan()`, streams per-image outcomes, summarizes into a single result. The images are made one after another, and `timeoutSeconds` covers the whole call: the default allows 150 seconds for each of the four images a call may make by default. Raise it with `maxImagesPerCall`. A sub-agent's call also ends at the sub-agent timeout. When only some images were made, the call counts as failed and the result says how many are missing, so the model does not report it as done; the finished images are kept. `notes` in the result says what was not honoured: images above `maxImagesPerCall`, a `quality` the user's settings fix, or a size the image model does not offer. The user's `imageSystemPrompt` goes with every image. See [image sizes](image-generation.md#image-sizes).

### `get_current_datetime`

Returns the current date and time in a requested timezone and locale.

- **Tool name:** `get_current_datetime`
- **Category:** `system`
- **Parameters:** `timezone` (IANA, e.g. `America/Sao_Paulo`), `locale` (BCP 47, e.g. `pt-BR`)
- **Execution:** Validates timezone, formats via `Intl.DateTimeFormat`, returns ISO UTC + localized datetime + offset.

### `read_file`

Reads the contents of a file from disk, as line-numbered text or as raw bytes.

- **Tool name:** `read_file`
- **Category:** `system`
- **Parameters:**
  - `path` (required, absolute, `~`-prefixed, or relative to the chat working directory)
  - `startLine` (optional, 1-based; default `1`; `view: 'text'` only)
  - `maxLines` (optional; default `2000`, max `5000`; `view: 'text'` only)
  - `view` (optional, `text` | `hex` | `base64`; default `text`)
- **Settings:** `allowedPaths`, `deniedPaths` (path lists; enforced by `resolveAndValidatePath`)
- **Execution:** Reads through a single file descriptor, and the size ceiling bounds the bytes
  the descriptor yields rather than the size `stat` claims — a file that under-reports its size
  or grows mid-read is refused at the cap, not read past it. Whole-file `sha256` is always
  recorded for the freshness ledger, even on a partial read. Result shape:
  `{ content, path, size, sha256, totalLines, startLine, endLine, truncated }`, plus `view` when
  it is not `text`.
- **`view: 'text'`** (10 MiB ceiling): returns line-numbered (`cat -n` style) content for the
  requested window and rejects any file with a NUL byte in its first 8 KiB, naming the byte
  views in the refusal. Per-line and window byte caps may set `truncated` and append a notice to
  use `startLine`/`maxLines` for more.
- **`view: 'hex'` / `view: 'base64'`** (256 KiB ceiling): returns the file's bytes transcoded, for
  any file, with no line structure (`totalLines: 0`) and no windowing — the whole result reaches
  the model, which is why the ceiling is much lower. A file past it is refused rather than
  truncated. `startLine`/`maxLines` are rejected alongside a byte view rather than dropped.
  A byte view records freshness exactly as a text read does, which is what makes `write_file`'s
  read-before-overwrite guard satisfiable for a binary file — no bypass argument exists on
  `write_file`.

### Line endings in file edits

Models write plain line feeds, also after reading a file with CRLF endings. When every line break
of the file is CRLF and the call has no carriage return, `edit_file`, `replace_range` and
`apply_patch` match its line breaks as CRLF and save the new lines with CRLF. In a file with
mixed endings, or when the call has a carriage return, the text is matched and saved as given.
Lines the call does not replace keep their endings.

`write_file`, `create_file` and `apply_patch`'s `Add File` save the content as given. They supply
the whole file, so the result has the endings of the content, and `write_file` is how a model
converts a CRLF file to LF.

The runtime does this, not the hub. An environment with an older runtime saves plain line feeds
and refuses a multi-line `edit_file` on a CRLF file, until its runtime is updated.

### `list_directory`

Lists files and directories at a path.

- **Tool name:** `list_directory`
- **Category:** `system`
- **Parameters:** `path` (optional, absolute, `~`-prefixed, or relative to the chat working directory; defaults to the bound directory, otherwise requires an absolute path)
- **Settings:** `allowedPaths`, `deniedPaths`
- **Execution:** [`list-directory.ts`](../../apps/api/src/services/tools/builtin/list-directory.ts) resolves the target path and calls `runtime.fs.listDirectory()` on the selected runtime, returning `{ path, entries: { name, type }[] }`.

### `glob`

Finds filesystem paths matching a glob pattern on the selected runtime.

- **Tool name:** `glob`
- **Category:** `system`
- **Parameters:** `pattern` (required, supports `*`, `**`, `?`, `[]`, `{a,b}`, `!`), `cwd` (optional base directory; absolute, `~`-prefixed, or relative to the chat working directory; defaults to the chat working directory; requires an absolute `cwd` when none is bound)
- **Settings:** `allowedPaths`, `deniedPaths`, `maxResults` (1–5,000; default 200), `includeDotfiles` (default `false`), `absolute` (default `false`)
- **Execution:** [`glob.ts`](../../apps/api/src/services/tools/builtin/glob.ts) resolves the target `cwd` and calls `runtime.fs.glob()` with the result cap and path policy. The runtime finds matching files and directories and reports `truncated` when capped, or when it had to leave out a directory it may not read.
- **Skipped directories:** A search does not enter a directory named `node_modules` unless `pattern` or `cwd` names `node_modules`; the directory itself can still be a match. Dependencies usually outnumber the project's own files and would use up the result limit. `skippedNodeModules` in the result counts the directories left out. Hidden files and directories are left out unless `pattern` or `cwd` names them or `includeDotfiles` is on; `skippedHidden` counts those the pattern would otherwise reach, except `.git`. Other generated directories, such as `dist`, `target` or `vendor`, are searched, because projects also keep their own files under those names. A remote runtime older than this rule searches `node_modules` too.
- **Depth:** `pattern` is matched against the path relative to `cwd`: `*.ts` finds files directly in `cwd`, `**/*.ts` at any depth. The `glob` filter of [`grep`](#grep) differs for a pattern without a slash.
- **Excluding:** a leading `!` lists what the rest of the pattern does not match, comparing it with the whole path: `!**/*.test.ts` leaves out tests at any depth, `!*.ts` only the `.ts` files directly in `cwd`. Hidden files and `node_modules` stay out as above, and an excluding pattern does not name them. A remote runtime older than this rule applies `!` to the first path component only.
- **Result paths:** re-anchored from `cwd` to the chat working directory, so a match can be passed
  straight into `read_file`. `absolute: true` opts out and returns absolute paths.

### `grep`

Searches files for lines matching a regular expression.

- **Tool name:** `grep`
- **Category:** `system`
- **Parameters:** `pattern` (required regex), `path` (optional file or directory; absolute, `~`-prefixed, or relative to the chat working directory; defaults to the bound directory, otherwise requires an absolute path), `glob` (optional file filter for directory searches), `caseInsensitive`
- **Settings:** `allowedPaths`, `deniedPaths`, `maxResults` (1–5,000; default 100), `maxMatchesPerFile` (default 20), `maxFileSizeBytes` (default 1 MB), `includeDotfiles`
- **Filter:** a `glob` without a slash matches file names at any depth, so `*.ts` finds `src/a.ts`. With a slash it matches paths relative to the searched folder, as [`glob`](#glob) does: `src/*.ts`, or `./*.ts` for the folder itself. A leading `!` excludes what the rest matches, under the same two forms: `!*.test.ts` skips those names at any depth, `!src/lib/**` skips that folder ([`glob`](#glob), "Excluding").
- **Line endings:** lines end at a line feed, and one carriage return before it is part of the line break: in a CRLF file `;$` matches as in an LF file, and `text` comes without the carriage return. A pattern that asks for a carriage return (`\r$`) keeps it on the lines, so it still finds CRLF files. A remote runtime older than this rule keeps the carriage return on every line.
- **Left-out files:** A folder search leaves out hidden entries, files above `maxFileSizeBytes`, binary files (a null byte in the first 8 KiB) and files it cannot read. The result counts them in `skippedHidden`, `skippedLargeFiles`, `skippedBinaryFiles` and `skippedUnreadableFiles`, each only when there are any, and `filesScanned` counts only files that were searched. A file named in `path` is searched up to 10 MB, or up to `maxFileSizeBytes` when that is higher; if it cannot be searched, the call fails with the reason. A named file that reports a size of 0, as files in `/proc` do, is read; a folder search does not read such files. A file that grows past the limit while it is read is searched up to its last whole line within the limit, and the result says `truncated`. A remote runtime older than these rules matches `*.ts` only directly in the folder and skips files without a count.
- **Safety:** The probe window is shared with `read_file`, so a file grep will search is a file `read_file` will open. The runtime validates the JavaScript regular expression and reports invalid patterns as `GrepPatternError`.
- **Execution:** [`grep.ts`](../../apps/api/src/services/tools/builtin/grep.ts) resolves the target path and calls `runtime.fs.grep()` with the pattern, optional glob filter, limits, and path policy. The runtime searches the file or directory and returns `{ file, line, text }` matches. A line longer than 2,000 characters is cut and ends in `…[truncated]`, as in `read_file`. `truncated` also covers a directory it may not read and a file it could not finish.
- **Skipped directories:** `node_modules` is left out unless `path` or `glob` names it, under the same rule as [`glob`](#glob), and `skippedNodeModules` counts the directories left out.
- **Result paths:** `matches[].file` is re-anchored from the search root to the chat working
  directory, for both directory and single-file searches, so a match can be passed straight into
  `read_file`.

### `bash` / `zsh` / `powershell`

Run a shell command and return its captured `stdout`, `stderr`, exit code, and timing. The three tools share one implementation (`buildShellTool`) and only differ by interpreter.

- **Tool names:** `bash`, `zsh`, `powershell`
- **Category:** `system`
- **Parameters:** `command` (required), `cwd` (optional working directory; absolute, `~`-prefixed, or relative to the chat working directory)
- **Settings:** `timeoutSeconds` (5s–600s, default 30s), `maxOutputBytes` (1KB–1MB per stream, default 100KB), `checkpointWorkspaceWrites` (default off; snapshots the git-listed files under the chat workdir around each command so a revert can restore them, up to 500 files / 16 MiB, adding roughly 0.1–1.5 s per command; changes are found by comparing files before and after, so a file another program edits during the command is recorded as the command's; see the checkpoint boundary in [agent-playbooks.md](../reference/agent-playbooks.md))
- **Availability:** `registerTools()` registers all three definitions. Turn capability resolution exposes only shells listed by the selected runtime’s capability manifest, with shell consent and user enablement also required. The API host’s `PATH` does not decide a remote environment’s shell availability.
- **Safety:** Disabled by default (`enabledByDefault: false`); requires explicit opt-in. The selected runtime enforces the execution timeout and per-stream `maxOutputBytes` cap (flagged via `truncated`). Parent abort (user cancel or stream teardown) is tracked separately from timeout and does not surface as a timeout error. On Linux and macOS a command that is cut off gets SIGTERM and two seconds to clean up before it is killed; on Windows it is ended at once.
- **Background processes:** Whatever a command leaves running is ended when the command returns, also with `nohup`. The exit code does not show it, so the result then carries `endedBackgroundProcesses: true` and the tool description says the same. On Linux and macOS a process that moved to its own session (`setsid`) is not ended and not reported.
- **Concurrency:** One runtime runs up to 16 shell commands at once, in slots of their own, so they never hold up git, `gh` or health calls. Another 16 can wait. The timeout starts when a slot is free; a command that finds the queue full, or waits 60 seconds, fails with a message that says it did not run.
- **Execution:** [`_shell-tool.ts`](../../apps/api/src/services/tools/builtin/_shell-tool.ts) resolves the selected runtime client, working directory, toolchain, and environment policy, then calls `runtime.shell.run()`. The Rust runtime owns interpreter spawning, output capture, and process cleanup. The returned `ShellCommandResult.termination.kind` is `exited`, `timed_out`, `aborted`, or `signalled`; the hub turns timeout and abort results into the corresponding tool errors. The error result keeps the `stdout` and `stderr` captured until then, within `maxOutputBytes`, with `truncated: true` when a stream had reached that limit. The tool description given to the model names the `timeoutSeconds` in force.

## Settings Policy

The settings policy (`settings-policy.ts`) provides pure functions for:

| Function                                    | Purpose                                                   |
| ------------------------------------------- | --------------------------------------------------------- |
| `getDefaultToolSettings(tool)`              | Returns defaults from tool metadata                       |
| `mergeToolSettings(tool, saved?, updates?)` | Three-way merge: defaults < saved < overrides             |
| `normalizeToolParameters(tool, params)`     | Validates parameter names, types, min/max, allowed values |

A `string` parameter whose text must name something carries `format` (`timezone` or `locale`). `assertToolParameterTexts()` refuses a new value `Intl` does not know, and the page says so before it sends one. Values already stored are not checked: one that failed would reset the whole tool to its defaults.

Parameter normalization throws `ToolParameterError` with a descriptive message on invalid values. The `executeTool()` function catches this via `getSafeEffectiveToolSettings()` and falls back to defaults to prevent corrupted saved settings from breaking tool execution.

Long-running builtins expose a `timeoutSeconds` setting: 5–600 with default 30 for `bash`, `zsh` and `powershell`, 5–1200 with default 600 for `generate_image`. The chat execution layer reads this value and cancels the tool call when the budget is exceeded; shell tools also forward the abort signal so timed-out or cancelled child processes are killed instead of orphaned. Shell tools distinguish timeout from parent abort in `ShellCommandResult.termination` so only genuine timeouts surface the timeout error message. Tools without `timeoutSeconds` keep the 30-second default.

## Tool Settings API

### `GET /api/settings/tools`

Returns all registered tools with their effective settings for the current user.

Response: `ToolSettingsListResponse`

```typescript
{
  tools: ToolSettingsDescriptor[];
}
```

### `PUT /api/settings/tools/:toolName`

Updates a tool's settings (enabled state and parameters).

Request: `UpdateToolSettingsBody`

```typescript
{
  enabled?: boolean;
  parameters?: Record<string, unknown>;
}
```

Returns 422 with `ToolSettingsError` if parameters are invalid or the tool cannot be disabled.

## Tool Mapper

`tool-mapper.ts` converts internal `ToolDefinition` shapes to provider wire formats:

| Provider            | Mapper                           | Format                                                        |
| ------------------- | -------------------------------- | ------------------------------------------------------------- |
| OpenAI Responses    | `toolDefsToResponsesAPI()`       | `{ type: 'function', name, description, parameters, strict }` |
| Gemini Interactions | `toolDefsToGeminiInteractions()` | `{ name, description, parameters }`                           |
| OpenAI-compatible   | `toolDefsToChatCompletions()`    | `ChatCompletionTool[]`                                        |

OpenAI Responses API applies `strict: true` when the _derived_ schema satisfies strict mode
requirements (`type: object`, `additionalProperties: false`, all properties required **at every
nesting depth**, no `oneOf`/`anyOf`/`allOf`/`not`/`$ref`/`minLength`/`maxLength`).
`toStrictSchema` produces that dialect at the Responses boundary; source schemas stay plain.

Every built-in tool is expected to pass after the transform. A tool that fails
`isStrictCompatible` on the derived schema should be fixed rather than exempted —
`tests/unit/services/providers/tool-mapper-strict.test.ts` asserts `strict: true` per tool id.

### Optional arguments are optional

Author plain JSON Schema: a genuine optional uses a single `type` and is absent from
`required`, and `minLength`/`maxLength` stay on the source so Anthropic and Gemini can
advertise them. OpenAI Responses has no optional key, so `toStrictSchema` derives that
dialect at the boundary: every property is added to `required`, previously-optional keys
become a nullable union (`type: ['string', 'null']`), and length bounds are dropped. The
executor still enforces the bounds.

```jsonc
// source (plain JSON Schema)                 // Responses wire (derived)
{ "properties": { "startLine": {              { "properties": { "startLine": {
    "type": "integer", "minimum": 1 } },          "type": ["integer", "null"], "minimum": 1 } },
  "required": ["path"] }                        "required": ["path", "startLine"] }
```

The parsing helpers in `services/tools/arg-parsing.ts` read `null` as "absent", so a model
that sends null (Responses strict) and a model that omits the key take the same path.
Numeric `minimum`/`maximum`, `enum`, `pattern` and `minItems`/`maxItems` survive in both
dialects.

### Malformed arguments are rejected, not substituted

A tool argument that is present but the wrong type raises `ToolArgumentError`
(classified `validation_failed`) rather than falling back to a default. Substituting a value
turns a correctable mistake into a plausible wrong answer: `grep` dropping a
`caseInsensitive: "true"` flag returns an empty result set the model reads as "the symbol
does not exist", and `list_directory({"path": 42})` returning the working directory reads as
a successful listing of the directory the model named.

The rule applies to model output only. Stored **settings** keep coercing to their defaults —
`clampIntegerSetting` and `getStringSetting` — because there is no model turn to hand a
correctable error to.

## Adding a New Tool

1. Create the tool file in `apps/api/src/services/tools/builtin/`.
2. Define `ToolDefinition`, `ToolSettingsMetadata`, and the `execute` function.
3. Export a `register(): void` function that calls `registerTool()`; keep registration out of module initialization.
4. Import that function in `apps/api/src/services/tools/register-tools.ts` and invoke it inside `registerTools()`. Startup already calls the registrar through `registerApplicationServices()`.
5. If the tool needs settings-aware behavior, provide a `buildDefinition` callback.
6. Add TypeBox schemas for request/response in shared contracts if the tool has its own API surface.
7. Add the tool name to `apps/api/tests/support/registration-expectations.ts`. Test its executor, settings merge, and registration/discovery; the existing registration and strict-schema tests use that expectation list.
8. For runtime I/O, declare the required consent capabilities and route operations through the selected runtime client. Registration must not bypass runtime consent or agent/user exposure policy.

### Minimal Example

Create `apps/api/src/services/tools/builtin/my-tool.ts`:

```typescript
import { getRequiredString } from '../arg-parsing';
import { registerTool } from '../registry';
import type { RegisteredTool } from '../types';

const MY_TOOL: RegisteredTool = {
  definition: {
    name: 'my_tool',
    description: 'Does something useful.',
    parameters: {
      type: 'object',
      properties: {
        input: { type: 'string', description: 'Input value' },
      },
      required: ['input'],
      additionalProperties: false,
    },
  },
  settings: {
    title: 'My Tool',
    description: 'A custom tool for specific tasks.',
    category: 'interaction',
    enabledByDefault: true,
    canDisable: true,
    defaultParameters: {},
    parameterDescriptors: [],
  },
  execute: async (args) => {
    const input = getRequiredString(args.input, 'input');
    return { result: `Processed: ${input}` };
  },
};

export function register(): void {
  registerTool(MY_TOOL);
}
```

Then wire it into the existing registrar (keep the other imports and calls):

```typescript
// apps/api/src/services/tools/register-tools.ts
import { register as registerMyTool } from './builtin/my-tool';

export function registerTools(): void {
  // ...existing builtin registrations...
  registerMyTool();
}
```

The complete path is `app.ts` → `registerApplicationServices()` → `registerTools()` →
`registerMyTool()` → `registerTool(MY_TOOL)`. After startup, `getTool('my_tool')` and
`getToolDescriptors()` discover it. The example is enabled by default, and per-turn capability
resolution adds its definition to the provider request when the agent and user policies
described above allow it. Run the registration, preload-smoke, and strict-schema tests through the isolated
[API test commands](../reference/testing.md); do not add an import to `tools/index.ts`.
