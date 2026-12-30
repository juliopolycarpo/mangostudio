# MCP Servers

MangoStudio can connect to [Model Context Protocol](https://modelcontextprotocol.io) servers
and expose their tools to the agent. Servers are managed per user; their tools are composed
onto the built-in tools for each turn and never enter the global tool registry.

## Where a server runs

Every server row carries an `environmentId` (default `local`). The session is opened by that
environment's **runtime**, not by the hub: a stdio server is spawned there, and an HTTP server
is dialed from there. That is the point of the field — `http://localhost:8081` configured on a
WSL environment resolves inside WSL, and a `uvx` command installed on a remote host runs on
that host.

The hub keeps what only it can own: the server rows, the secret store, tool naming, the
pending-elicitation registry, and the settings UI. See
[hub-runtime.md](../architecture/hub-runtime.md) for the boundary itself.

Consequences worth knowing:

- A chat only sees the servers bound to **its** environment. A server on another environment is
  absent from the turn, not offered-and-rejected — a tool whose side effects land on the wrong
  machine is worse than a missing tool. The tool-settings page still lists every server, because
  a per-tool toggle has to be reachable wherever the server lives.
- A server's own card (`GET /api/mcp/servers/:id/tools`) returns each tool with its saved switch,
  so it is right also while the server is off or too slow for the tool-settings list.
- Moving a server between environments is an ordinary field edit. The old session is dropped and
  the next use connects on the new machine; no restart.
- An environment with MCP servers bound to it cannot be deleted until they are moved or removed.
- Sessions live in the runtime process. If a runtime restarts (crash, WSL reboot, remote
  reconnect) its sessions are gone; the hub rebuilds them lazily on next use, exactly like a
  server that dropped its own connection.

## Transports

Two MCP transports are supported (`crates/mangostudio-runtime-cold/src/mcp/sdk.rs`). They are
independent of the environment transport that connects the hub to the runtime.

- **stdio** — the runtime spawns a process (`command` + `args`) and speaks MCP over its
  stdin/stdout. The server runs as a child of the runtime, with the runtime's privileges, on the
  runtime's machine.
- **http** — the runtime connects to a Streamable HTTP endpoint (`url`). A modern Streamable
  HTTP client is tried first; on a 4xx from the initialize POST it falls back to the legacy
  SSE transport, per the MCP spec-compat recipe.

Only `crates/mangostudio-runtime-cold/src/mcp/sdk.rs` depends on the Rust MCP SDK (`rmcp`); the rest
of the runtime speaks the project-owned traits in `mcp/client.rs`, and the hub consumes the
`McpClientHandle` wrapper, so an SDK bump stays contained to that file. API test fixtures (for
example the servers under `apps/api/tests/support/fixtures/mcp/`) may import
`@modelcontextprotocol/sdk` to stand up controlled peers.

## Configuration

Servers are stored in the database and managed through the API
(`apps/api/src/modules/mcp-servers/http/mcp-server-routes.ts`) and the MCP settings page
(`apps/frontend/src/features/settings/mcp/`). Fields
(`apps/shared/src/mcp/schemas.ts`):

| Field           | Applies to | Notes                                                                                      |
| --------------- | ---------- | ------------------------------------------------------------------------------------------ |
| `name`          | both       | Display name (≤ 100 chars).                                                                |
| `slug`          | both       | Per-user unique id, `^[a-z0-9]+(?:-[a-z0-9]+)*$` (≤ 64 chars). Becomes the tool namespace. |
| `transport`     | both       | `stdio` or `http`.                                                                         |
| `environmentId` | both       | Environment whose runtime hosts the session; defaults to `local`.                          |
| `command`       | stdio      | Executable to spawn: the program alone, never split into arguments.                        |
| `args`          | stdio      | Argument vector.                                                                           |
| `env`           | stdio      | **Non-secret** child environment variables.                                                |
| `secretEnv`     | stdio      | Secret child environment values — write-only, stored in the secret store.                  |
| `url`           | http       | Streamable HTTP endpoint.                                                                  |
| `headers`       | http       | Auth headers — write-only, stored in the secret store.                                     |
| `enabled`       | both       | Disabled servers contribute no tools.                                                      |
| `timeoutMs`     | both       | Per-request cap; `null` uses the built-in default.                                         |

### Portable export and conflict-aware import

Settings → MCP can export all or selected servers as a stable portable v1 document. Its
`mcpServers` map stays ecosystem-compatible; the optional `x-mangostudio` namespace carries
safe metadata and unresolved secret names. Database/user ids, timestamps, runtime status,
errors, and secret values are never serialized. Entries and object keys are sorted so two
equivalent exports produce reviewable diffs.

Import accepts a browser file, pasted JSON, or an absolute (or `~`-prefixed) `.json` path on
the API host (capped at 1 MiB). Preview normalizes configurations and compares exact
fingerprints, slug/name, canonical URL, and stdio command+arguments. Exact matches default to
**skip**; non-identical collisions require an explicit **skip**, **replace**, or **copy**
decision, with a deterministic copy name/slug shown before apply. A new entry or a copy lands
on Local. A replacement stays on the environment of the server it replaces and stays switched on
or off as that server was, with its time limit, unless the source says otherwise; the preview shows
the environment and the state. A source says so with `disabled` (other clients) or with `enabled`
in `x-mangostudio`. A replacement also keeps the server's display name when the source gives none.
It stores only the secrets the source carries, and before apply the preview names the secret
environment variables and headers of the chosen server that it would delete. Only that server's
owner sees these names, and never their values. `"type": "sse"` is imported as `http`, which falls
back to SSE when the server refuses the streamable handshake.
Unsupported transports,
`${VAR}`-style placeholders, malformed entries, and duplicate source slugs are reported,
never guessed. An editor expands a placeholder before it starts the server; MangoStudio passes
the text on unchanged. So a placeholder in the command, arguments or `env` of a v1 document is
accepted: it is the stored value, and the server at the source already received it.

Credential-shaped literals are redacted in preview and converted to write-only secret
storage. Exported secret names are unresolved references; the destination must supply their
values before applying an add, replacement, or copy. A preview token binds the source bytes
and current managed configuration, so an edited file or concurrent server change requires a
fresh review.

Legacy public env credentials are exported as unresolved secret names, and URL userinfo is
converted to an unresolved `Authorization` header. Credential-shaped URL query parameters
cannot be represented safely and must be moved to write-only headers before export/import.
Export also refuses a stdio server with a credential in its command or arguments (`--api-key=…`,
`--token …`, `--header "Authorization: …"`, a URL with a credential, or any of these inside a
script such as `sh -c "export API_KEY=…; server"`) and names the server and the place; move the
value to `secretEnv`. References such as `$TOKEN` and `${TOKEN}` are exported. `--key` is refused
only with a value that looks generated, because `--key server.pem` is a TLS option. A secret that
is a bare positional argument or part of a JSON argument is not recognized.

The portability endpoints are `POST /mcp/servers/portability/export`,
`POST /mcp/servers/portability/import/preview`, and
`POST /mcp/servers/portability/import/apply`. Apply prevalidates every decision, assigns new
ids, stages secret bundles under those ids, then deletes/replaces/inserts all selected rows in
one Kysely transaction. A database failure rolls back every row and removes all staged
secrets. After commit, replaced sessions and old secret bundles are disposed. The external
OS secret store is not part of the SQLite transaction; its atomicity is implemented through
staging and compensation.

The original create-only `POST /mcp/servers/import/preview` and
`POST /mcp/servers/import` endpoints remain available for compatible integrations. They keep
their idempotent duplicate-slug behavior while routing credential-shaped environment values
into write-only storage.

## Secret handling

Auth is kept out of plaintext config. For http servers, header **values** are accepted on
write only and persisted to the secret store; responses and the server row expose only the
header **names** (`headerNames`). Stdio servers use `env` for non-secret variables and
`secretEnv` for write-only values; responses expose only `secretEnvNames`. At spawn time the
two maps are merged, with secret values winning on a duplicate key.

A server has two secret-store entries, `mcp-headers:<id>` and `mcp-headers:<id>:spare` (`mcp-env` for
stdio), and `mcp_servers.secretSlot` names the one in use. An edit writes new values to the unused
entry, then the row, then removes the old entry. The address and its credential therefore change in
one row write: if the store refuses the values, the save answers 503 `SECRET_NOT_STORED` and nothing
changed, and a hub that dies between the steps starts with the old pair or the new one.

Deleting a server always removes its row. When the store refuses or does not answer, the response
has `secretsLeft` with the names of the entries that may still be there, and Settings shows them
once. `unconfirmed` marks names under which there may never have been a value: the store did not
answer, and the row does not say. That is the case for a server in the `primary` slot, which
migration 078 gave every server it found, and for a Direct URL token. Connectors and Direct URL environments answer the same way
(`apps/api/src/services/secret-store/remove-stored-secrets.ts`).

The spawned child does **not** inherit the runtime process environment wholesale. Only a small
allowlist (`PATH`, `HOME`, `TERM`, … — see `child_env` in `crates/mangostudio-runtime-cold/src/mcp/stdio.rs`) plus
the managed public and secret environment maps is forwarded, so connector API keys and the
app's auth secret never leak accidentally. Exported shell functions are stripped to avoid a
Shellshock-style injection vector.

### Secrets and remote environments

The secret store stays hub-side — one source of truth. When a session opens on a non-local
environment, the values are delivered **at connect time** and held in that runtime's memory for
as long as the session lives. They are never written to disk there and never appear in a log
line. The settings form says so before you save: assigning a secret-bearing server to a
non-local environment shows the machine those credentials will travel to.

Delivery is **refused**, not warned about, over a plaintext transport that leaves the local
network: a Direct URL environment on `http://` whose host is neither loopback nor an RFC1918 /
RFC4193 address gets a typed error naming TLS
(`apps/api/src/services/mcp/secret-transport-guard.ts`). A hostname that is not a literal
address cannot be proven local, so it is treated as public. Put the runtime behind a TLS
reverse proxy, or keep the secret-bearing server on an environment the hub reaches privately.

stdio, WSL and Local environments never put the credential on a wire at all; ssh is
encrypted by construction; a dial-in WebSocket runtime chose its own hub URL, and the hub sees
a socket a reverse proxy may already have terminated — so those are not judged here.

## Tool namespacing and per-agent allowlists

Each server tool is exposed as `mcp__<slug>__<tool>`
(`apps/shared/src/mcp/tool-naming.ts`). The slug charset forbids underscores, so the
first `__` after the `mcp__` prefix unambiguously terminates the slug. Tool descriptions are
prefixed with `[<server name>]` so the model can tell servers apart.

`<tool>` is the server's own name, unchanged, and it is what agent tool lists, tool settings and
messages store. MCP allows names that vendors refuse: Anthropic and OpenAI accept only letters,
digits, `_` and `-`, up to 64 characters, and refuse the whole request over one bad name. For such
a tool only the request to the vendor differs: `mcp__srv__admin.tools.list` goes out as
`mcp__srv__admin_tools_list_<hash of the real name>`, and calls are mapped back
(`apps/api/src/services/providers/core/tool-wire-names.ts`).

An agent's tool allowlist (`toolNames`) admits MCP tools three ways:

- `*` — every tool, built-in and MCP;
- `mcp__<slug>__*` — every tool of one server;
- `mcp__<slug>__<tool>` — one exact tool.

A tool must also be enabled in the user's tool settings; a disabled MCP tool never reaches the
provider. The set of resolved MCP tools is folded into the agent runtime hash, so enabling,
disabling, or reconfiguring a server invalidates any cached continuation for the next turn.

The built-in agents (Default and Explore) start with `*`, so they can also use servers added or
switched on later. A turn decides that by name: it connects only to the enabled servers of the
chat's environment, once. The settings pages list the tools of every server, on every environment,
so the person can see and switch each one.

In **Settings → Agents**, _All tools, including ones added later_ is `*`. Unticking a tool saves the
names of the ticked tools instead, taken from the servers listed then. A server that is off or does
not answer is not listed, so its tools are left out too. Ticking the box again before saving returns
to `*`.

An agent saved with a list of names keeps it, including the lists that older versions stored when
a built-in agent was saved for any reason: the hub cannot tell those from a deliberate choice. If a
server shows as connected but the agent refuses its tools, tick _All tools, including ones added
later_ on that agent and save.

## Timeouts and connection lifecycle

Connections are lazy and per `(user, server)` — a server row belongs to exactly one
environment, so that pair stays unique: the first use connects, concurrent callers share the
in-flight connect, and idle sessions are kept alive until the server row changes or the app
shuts down (`apps/api/src/services/mcp/connection-manager.ts`). There is no background
retry loop: the settings page reads a server's tools once after it was added, edited, enabled or
imported, and nothing repeats a failed connect. The page keeps at most four such reads open,
counting the prompts and resources the chat's MCP menu asks for, because a browser opens six
connections per host and a slow server holds its read until it times out. Every change of a status is published on the
`settings` topic (scope `mcp`), so an open page follows it. A dropped or crashed session (status falls to `disconnected`) simply reconnects on
next use. An HTTP server that restarted answers 404, or a 400 that does not name the request; the
runtime then drops the session and publishes `closed`. A listing or another read is repeated once on
the new session. A tool call is never repeated, because it may have run: the model gets the failure
and its next call reconnects. Other error statuses (401, 429, 5xx) fail one request and keep the
session. During turn resolution, each server gets a 3s budget to connect and list its tools; a
server that misses the budget is skipped and logged, and never fails the turn or hides other
servers' tools. For the next 5 minutes that server gets 200ms, so only one message waits for a server
that is down. Each turn still starts a connect that goes on in the background: once the server
answers, its tools are in the next turn. Editing the server gives it the full budget at once. Tool
execution honors the server's `timeoutMs` (default 60s), enforced by the
SDK so a timed-out request is actually cancelled.

Failures degrade instead of aborting the turn: a server tool error, an unreachable server, or a
timeout is recorded as a typed error tool result and the turn continues. Oversized results are
capped at 64 KiB with a truncation marker, runtime-side
(`crates/mangostudio-runtime-cold/src/mcp/content.rs`) so the cap applies before the wire.

Two deadlines compose. The runtime applies the server's `timeoutMs` to the MCP request; the hub
applies a slightly later deadline to the protocol request carrying it. The runtime's always
fires first, so the error a user sees is the one that can name the server that stopped
answering.

Neither deadline runs while a [form](#form-elicitation) waits for the person. The tool gets its
full `timeoutMs` again once no form is open and one was accepted or declined. All the forms of one
call may wait 30 minutes together; after that the call fails with `the server's form had no answer
within 30 minutes`. A runtime that does not pause its own limit still ends the call at `timeoutMs`,
and so does an older hub, 5 seconds later.

### Capability inspection and lazy connections

Enabled MCP servers are also connected lazily when the chat capability inspector opens. The
inspector performs the same cached tool listing as turn startup so its projection matches exactly
what the selected chat, model, and agent would send to the provider. That connection is shared
with the turn pipeline, so inspecting capabilities also warms the next turn.

This means opening the inspector can spawn an enabled stdio server or open an enabled remote MCP
session even though the projection is read through a `GET` endpoint. Disable a server in
**Settings → MCP** when it should not be started or contacted. This parity-versus-side-effect
trade-off is intentional; see [#540](https://github.com/juliopolycarpo/mangostudio/issues/540).

## Form elicitation

MangoStudio declares the MCP client `elicitation.form` capability
(`crates/mangostudio-runtime-cold/src/mcp/sdk.rs`, via `SdkConnector::handler`). When a server sends `elicitation/create` during
an in-flight tool call, the API parks the request
(`apps/api/src/services/mcp/elicitation-registry.ts`), streams an `mcp_elicitation_request` SSE
chunk into the open chat turn, and renders a form card. The user accepts (with field values),
declines, or cancels via `POST /mcp/elicitations/:id/respond`; that unblocks the awaited MCP
tool call so it can finish normally. The tool's time limit [does not run](#timeouts-and-connection-lifecycle) while
the form waits. Stop, disabling the server, the server exiting and the end of the turn still end
the wait. Later calls to the same server, from any chat, queue behind the waiting one.

URL-mode elicitation is not declared; the SDK answers an unexpected URL request with a JSON-RPC
`-32602` error, as the MCP specification requires. If the tool call ends while a form is still
pending — it returns cleanly, returns `isError: true`, throws, times out, aborts, or loses its
session — the registry answers `{ action: "cancel" }` and records the cause as the elicitation's
terminal reason.
Without an active turn sink (for example a server probing elicitation outside a chat tool
call), the handler also cancels.

Sent values are not stored, because a field may hold a secret: a reloaded or remounted card
lists the field names and, for an accepted form, says that answers are not kept.

## Rich tool results

The model always receives the flattened text result: text blocks and text-bearing embedded
resources are inlined (capped at 64 KiB), and rich blocks contribute a bracketed placeholder.
In parallel, image content blocks and allowlisted binary embedded resources of a successful
call are persisted (`apps/api/src/services/mcp/rich-content.ts`) and rendered inline in chat as
`mcp_media` message parts carrying provenance (server slug, tool name, tool call id):

- **Images** (`image/png|jpeg|webp|gif|avif`) go through generated-image storage and render
  like `generate_image` output. They are not registered as gallery artifacts.
- **Binary embedded resources** (`application/pdf`) become chat attachments with a download
  chip.

Persistence is best-effort per block with a 10 MiB decoded-size cap: an oversized, disallowed,
or failing block is logged and skipped, leaving only the text placeholder — never failing the
tool call.

## Resources and prompts

Servers advertising the `resources` or `prompts` capability get two extra surfaces
(`apps/api/src/modules/mcp-servers/application/mcp-resource-prompt-service.ts`):

- **Settings → MCP** — each server card has a resources browser that lists resources and
  previews text contents inline.
- **Chat composer** — the MCP menu lists every enabled server's prompts and resources. A prompt
  inserts its resolved text into the input (argument-bearing prompts get a small form first).
  A resource is attached to the current chat as context: `POST
/mcp/servers/:id/resources/read` with a `chatId` persists text (`text/plain`, `markdown`,
  `csv`, `json`), image, and PDF contents as chat attachments, and the next turn carries their
  ids through the existing attachments pipeline.

Endpoints are capability-gated: a server that did not advertise the primitive answers 404 with
code `UNSUPPORTED`, and the UI hides the affordance. Prompt resolution
(`POST /mcp/servers/:id/prompts/resolve`) flattens each prompt message to plain text — inserted
prompts are ordinary composer text with no new message semantics.

## Trust model

An **stdio** server is a process spawned with the privileges and file access of the runtime
hosting it — treat it exactly like software you install and run on that machine, and only
configure commands you trust. An **http** server runs behind an endpoint; its tools can still
act on whatever that endpoint exposes, so review a server before enabling it and scope agents
with per-server allowlists.

Binding a server to a non-local environment extends both statements to that machine: the
command runs there, with that machine's access, and any stored credentials are delivered there.

## Troubleshooting

- **A server's tools don't appear.** Confirm the server is enabled and that the agent's
  allowlist admits its tools (`*`, `mcp__<slug>__*`, or the exact name). Use the **Test** action
  on the settings page to probe the connection and list tools without running a turn. A disabled
  server can be tested too; its session ends with the test.
- **`status: error` after a save or a Test.** The `statusError` detail carries the connection or handshake
  failure (bad command, unreachable URL, rejected headers).
- **stdio server can't find a binary or config.** The child env is allowlisted; pass public
  values through `env` and credentials through write-only `secretEnv`. Check the binary exists
  on the server's **environment**, not on the hub — they can be different machines.
- **A server's tools vanished after switching a chat's environment.** They are scoped to the
  environment they are bound to. Move the server in **Settings → MCP**, or switch the chat back.
- **`statusError` mentions TLS.** The server stores secrets and its environment is reached over
  plaintext `http://` to a public host; delivery is refused. Use `https://`, or a loopback or
  private-network address.
- **A tool call returns a timeout error.** Raise the server's `timeoutMs`, or check whether the
  server hangs; the turn still completes with the error result recorded.
- **A long tool result looks cut off.** Results over 64 KiB are truncated with a marker by
  `crates/mangostudio-runtime-cold/src/mcp/content.rs`, to protect the context window.
