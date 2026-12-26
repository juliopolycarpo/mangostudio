# API Reference

MangoStudio exposes a REST API under `/api/` and an SSE streaming endpoint.

`@mangostudio/shared` contracts are the source of truth for request and
response types. This page is a contributor-facing map of the current surface,
not a generated OpenAPI reference.

## Base URL

```
http://localhost:3001/api
```

## Authentication

Session-based via Better Auth. Include credentials in requests:

```typescript
fetch('/api/chats', { credentials: 'include' });
```

The frontend uses Eden Treaty which handles this automatically.

For automation outside the browser, use scoped API keys (`x-api-key`). See
[`external-api.md`](./external-api.md) for enablement, scopes, errors, and
examples.

### Auth Endpoints

| Method | Path                        | Purpose                                                                                   |
| ------ | --------------------------- | ----------------------------------------------------------------------------------------- |
| `POST` | `/api/auth/sign-up/email`   | Create account                                                                            |
| `POST` | `/api/auth/sign-in/email`   | Log in                                                                                    |
| `GET`  | `/api/auth/get-session`     | Get current session                                                                       |
| `POST` | `/api/auth/sign-out`        | Log out                                                                                   |
| `GET`  | `/api/auth/sign-up-status`  | Whether a sign-up would be admitted: `{ "open": boolean }`                                |
| `POST` | `/api/auth/change-password` | Change the password; `revokeOtherSessions: true` ends every session and answers a new one |

Sign-up creates the hub's first account. After that it answers 403 `SIGN_UP_CLOSED` unless the hub
is configured with `ALLOW_SIGN_UP=true` ([Accounts](../operations/deployment.md#accounts)).

### Account Endpoints

They take a browser session only; an API key is refused with 403 `API_KEY_SCOPE_FORBIDDEN`.

| Method   | Path                        | Purpose                                                                                                                                                                                                              |
| -------- | --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET`    | `/api/account/sessions`     | Sessions of the account with their browser and age, never a token                                                                                                                                                    |
| `DELETE` | `/api/account/sessions/:id` | End one other session; 409 for the one in use                                                                                                                                                                        |
| `DELETE` | `/api/account/sessions`     | End every other session: `{ "ended": number }`                                                                                                                                                                       |
| `GET`    | `/api/account/deletion`     | What a deletion leaves: `{ "machines": string[], "signUpAfter": "unchanged" or "open" or "closed", "databaseCopies": "none" or "deleted" or "kept" }`                                                                |
| `DELETE` | `/api/account`              | Delete the account, `{ "password": string }`; 400 `WRONG_PASSWORD`, 409 while a request of the account does not finish, 500 `ACCOUNT_KEY_NOT_REMOVED` ([what goes](../operations/deployment.md#deleting-an-account)) |

## Chat Endpoints

| Method   | Path                              | Auth | Purpose                                            |
| -------- | --------------------------------- | ---- | -------------------------------------------------- |
| `GET`    | `/api/chats`                      | Yes  | Page user's chats                                  |
| `GET`    | `/api/chats/overview`             | Yes  | Totals per folder and harness                      |
| `GET`    | `/api/chats/activity`             | Yes  | Chats with a live turn, and which wait for you     |
| `GET`    | `/api/chats/:id`                  | Yes  | One chat by id                                     |
| `GET`    | `/api/chats/:id/deletion-preview` | Yes  | Number of images a delete takes out of the gallery |
| `POST`   | `/api/chats`                      | Yes  | Create new chat                                    |
| `PUT`    | `/api/chats/:id`                  | Yes  | Update chat (title, model)                         |
| `DELETE` | `/api/chats/:id`                  | Yes  | Delete chat                                        |
| `GET`    | `/api/chats/:id/todos`            | Yes  | Current todo list state                            |

`GET /api/chats` returns one page, `{ items, nextCursor }` (`ChatListPage` from
`@mangostudio/shared/chat`), most recently updated first. `limit` is 1 to 100 (default 50). Pass
the previous page's `nextCursor` as `cursor` to read the next; `nextCursor` is `null` on the last
page. A malformed `cursor` answers 400 with `code: "VALIDATION"`.

`q` keeps only the chats whose title, workdir folder name (the last path segment) or runner label
(`mango` for the built-in runner, the target id for a vendor) contains it. Matching is a literal
substring (`%` and `_` are ordinary characters) that ignores case and accents, surrounding
whitespace is trimmed, and a blank `q` lists everything. Both sides are Unicode case-folded and
stripped of combining marks, so `CONFIGURAÇÃO`, `configuração` and `configuracao` all find
`Configuração`, `STRASSE` finds `Straße`, and `ISTANBUL` finds `İstanbul`. `q` is at most 100
characters (`CHAT_SEARCH_MAX_LENGTH`), else 422. The matches page with the same `limit` and `cursor`.
The folded text of each chat is stored in `chats.searchText`, written with the title, workdir and
runner. A substring match cannot use an index, so SQLite walks the account's chats newest first and
tests each until the page is full: a common term returns after the first page's worth of rows,
while a rare or absent term reads every chat the account has (about 1 ms at 2,000 chats and 8 ms
at 10,000 on the development machine). An FTS5 trigram index was measured and not adopted: it
saved about 7 ms on that worst case at 10,000 chats, was slower for common terms, and cannot answer
a query shorter than three characters.

`GET /api/chats/:id` returns the chat as the list shows it, for a client that holds only some pages
of the list. A chat that does not exist and one another account owns both answer 404 with
`code: "NOT_FOUND"`.

`GET /api/chats/activity` returns `{ items: [{ chatId, state }] }` (`ChatActivityList` from
`@mangostudio/shared/chat`), one item for each chat of the account with a live turn. `state` is
`waiting` while the turn is stopped on the person (a tool approval or a question from an external
agent, or an MCP form) and `answering` otherwise. A chat that is not listed has no live turn. The
hub answers from memory, so the list is empty after a restart. A question card from
`ask_user_question` ends its turn, so that chat is not listed. Replies written by
`POST /api/respond` and `POST /api/generate` are not listed either. Read it again on each frame of
the [`chat-activity` topic](../architecture/realtime.md#topics).

`GET /api/chats/:id/todos` returns `{ todos, updatedAt }` (`ChatTodosResponse` from
`@mangostudio/shared/todos`); `updatedAt` is `null` when the chat has no todo list yet.
The list is kept live during streaming by the `todo_update` SSE chunk.

Use `PUT /api/chats/:id` with `UpdateChatBodySchema` to update a chat.

## Message Endpoints

| Method | Path                          | Auth | Purpose                 |
| ------ | ----------------------------- | ---- | ----------------------- |
| `GET`  | `/api/chats/:chatId/messages` | Yes  | List messages in a chat |
| `GET`  | `/api/messages/images`        | Yes  | Page the image gallery  |
| `POST` | `/api/messages`               | Yes  | Create a message        |

`GET` pages the transcript (`MessagesPage` from `@mangostudio/shared/chat`). Query:
`limit` (an integer from 1 to 100, default 50; any other value is refused with 422), `cursor`, and `order` — `asc` (the default) reads from the oldest
message, `desc` from the newest. A page is chronological, oldest message first, in both
orders: `order` picks which window of the transcript the page is, and `nextCursor` names the
edge of the page that faces the messages not read yet (its last message for `asc`, its
first for `desc`), `null` on the last page. The frontend opens a chat with `order=desc` and
asks for the older pages as the reader scrolls up.

The cursor is an opaque `(timestamp, rowid)` position, not a direction: one issued under
either order is read as a position by the other. A bare numeric timestamp from an older
build is still accepted (after every message of that timestamp for `asc`, before every one
of it for `desc`); an empty or malformed cursor is rejected with a 400, and an unknown `order`
with a 422 like any query the schema refuses.

`GET /api/messages/images` pages the gallery of generated images (`GalleryPage` from `@mangostudio/shared/chat`). Query: `cursor` and `limit`, with the same bounds as the transcript: an integer from 1 to 100, default 50, and 422 for anything else. `nextCursor` is `null` on the last page.

Update a message with `PUT /api/messages/:id` and `UpdateMessageBodySchema`. A `text` patch on a message whose turn is still generating answers 409 `CONFLICT`, because the turn's writer keeps extending the text it stored; send `isGenerating: false` in the same patch, or edit after the turn settles.

Create a message with `POST /api/messages` and `CreateMessageBodySchema`: required `id`, `chatId`, `role`, `text`, and `timestamp`; use the shared chat schema for optional fields.

## Activity Endpoints

| Method | Path            | Auth | Purpose                          |
| ------ | --------------- | ---- | -------------------------------- |
| `GET`  | `/api/activity` | Yes  | Page the account's activity feed |

Query: `since` (epoch ms, exclusive), `workdir`, `limit` (≤100, default 30),
`cursor`. Returns `ListActivityResponse` from `@mangostudio/shared/activity` —
`events` newest-first, plus `nextCursor` when more remain. The cursor is an
opaque keyset token; do not construct one.

Rows the running build cannot re-validate against `ActivityEventSchema` are
omitted from `events` rather than failing the request, so a downgrade reads a
newer build's feed without losing the rest of it. Paging still advances past
them.

## Generation Endpoints

| Method | Path                  | Auth | Purpose                     |
| ------ | --------------------- | ---- | --------------------------- |
| `POST` | `/api/respond`        | Yes  | Non-streaming text response |
| `POST` | `/api/respond/stream` | Yes  | SSE streaming text response |
| `POST` | `/api/generate`       | Yes  | Direct image generation     |

Direct generation uses `GenerateImageBodySchema`: required `chatId` and `prompt`; optional `model`, `systemPrompt`, `promptSettings`, `referenceImageUrl` and `imageQuality`. Both generation request schemas live in `apps/shared/src/generation/schemas.ts`. Select `model` from the configured catalog; the placeholder below is not a vendor recommendation.

When the provider refuses or fails, `POST /api/respond` answers 502 with the reason the streaming
route reports in its `error` event, and 504 when the provider goes quiet. The code is `PROVIDER_ERROR`
unless a more specific one from the table below applies. A rate limit of the provider is a 502 too:
429 is the hub's own limit. An API key quoted in the provider's text is replaced. `POST /api/generate`
answers a refusal, such as one by a safety filter, the same way, and so do
`POST /api/chats/:id/compact` and `POST /api/chats/:id/summarize-to-new-chat` when the provider refuses
to write the summary.

### Which model answers

`model` is optional on both respond routes. The hub takes the first of these that is set, and the
composer follows the same order (`selectChatTextModel` in `@mangostudio/shared/generation`):

1. `model` in the request;
2. the model chosen for the chat (`textModel`, else `model`);
3. the model of the agent that runs the turn (the request's `agentId`, else the chat's agent);
4. the model of the chat's newest text reply;
5. the first available text model.

Compaction, "continue in a new chat" and capability inspection resolve a missing `model` the same
way. A subagent runs on its own agent's model, else on the model of the turn that delegated to it.

A model answers only while a connector has it switched on. The catalog also lists the models that
are switched off, and a connector with every model off serves none. A model named by any of these
sources that is off, or whose connector is gone, is not replaced by the next in the list, because
that would send the chat's history to another provider. The turn answers 503 with `code:
"PROVIDER_ERROR"` and `details: { "reason": "model-removed", "action": "select-model", "modelId" }`.
Image generation, titles and commit messages refuse such a model the same way.

### Streaming Request Body

```json
{
  "chatId": "string",
  "prompt": "string",
  "thinkingEnabled": true,
  "reasoningEffort": "medium",
  "toolIntent": "image_generation_requested",
  "model": "<configured-model-id>",
  "attachmentIds": []
}
```

### Streaming Response

SSE with `Content-Type: text/event-stream`. See [../architecture/streaming.md](../architecture/streaming.md) for the event catalog.

## Settings Endpoints

### App Settings

| Method | Path                | Auth | Purpose             |
| ------ | ------------------- | ---- | ------------------- |
| `GET`  | `/api/settings/app` | Yes  | Get app settings    |
| `PUT`  | `/api/settings/app` | Yes  | Update app settings |

### Connectors

| Method   | Path                                  | Auth | Purpose               |
| -------- | ------------------------------------- | ---- | --------------------- |
| `GET`    | `/api/settings/connectors`            | Yes  | List connectors       |
| `POST`   | `/api/settings/connectors`            | Yes  | Add connector         |
| `DELETE` | `/api/settings/connectors/:id`        | Yes  | Remove connector      |
| `PUT`    | `/api/settings/connectors/:id/models` | Yes  | Update enabled models |

### Provider Settings

| Method | Path                                | Auth | Purpose                   |
| ------ | ----------------------------------- | ---- | ------------------------- |
| `GET`  | `/api/settings/providers`           | Yes  | List provider descriptors |
| `GET`  | `/api/settings/providers/:provider` | Yes  | Get provider descriptor   |
| `PUT`  | `/api/settings/providers/:provider` | Yes  | Update provider settings  |

### Tool Settings

| Method | Path                            | Auth | Purpose               |
| ------ | ------------------------------- | ---- | --------------------- |
| `GET`  | `/api/settings/tools`           | Yes  | List tool descriptors |
| `PUT`  | `/api/settings/tools/:toolName` | Yes  | Update tool settings  |

### Agent Settings

| Method   | Path                            | Auth | Purpose                |
| -------- | ------------------------------- | ---- | ---------------------- |
| `GET`    | `/api/settings/agents`          | Yes  | List agent profiles    |
| `GET`    | `/api/settings/agents/:agentId` | Yes  | Get an agent profile   |
| `PUT`    | `/api/settings/agents/:agentId` | Yes  | Update an agent        |
| `POST`   | `/api/settings/agents`          | Yes  | Create a user agent    |
| `DELETE` | `/api/settings/agents/:agentId` | Yes  | Delete a user agent    |
| `POST`   | `/api/settings/agents/preview`  | Yes  | Preview agent markdown |

Every agent carries an opaque `revision`. Send it unchanged as `If-Match` when saving an edit: if
the agent changed since, the answer is 409 `CONFLICT` and nothing is written. For a Markdown agent
that includes a change another program made to the file. A `PUT` without `If-Match` replaces what is
stored. `PUT /api/mcp/servers/:id` takes the `revision` of an MCP server the same way.

Deleting an agent does not touch the chats that use it. Their turns run as Default, whether the
request leaves `agentId` out or names the chat's stored agent, and so does continuing an
interrupted turn. Naming any other agent that does not
exist answers 404, and so does retrying a tool call that a deleted agent made.

A Markdown agent also carries `frontmatter`: the text between the `---` lines of its file. Send it
back with an edit. The hub then rewrites only the entries whose field changed and keeps comments,
nested entries such as `hooks`, and keys it does not know exactly as they are. Without it, the hub
writes the frontmatter anew from the fields and `metadata`, which holds no nested values.

### Prompt Rules

| Method | Path                                | Auth | Purpose                   |
| ------ | ----------------------------------- | ---- | ------------------------- |
| `GET`  | `/api/settings/rule-files/defaults` | Yes  | List rule files           |
| `POST` | `/api/settings/rule-files/preview`  | Yes  | Preview rule file content |

The preview body is `{ "path": "~/.mango/AGENTS.md" }` (`RuleFilePreviewBodySchema`); defaults return rule-file descriptors, not file contents.

Every descriptor names the library location it is read through in `locationId`. The two built-in files are the registry's `mango-instructions` and `claude-instructions`, so their paths follow `MANGOSTUDIO_CONFIG_HOME` and `CLAUDE_CONFIG_DIR` exactly as the library does. A user-named path is `custom-instruction`: read-only, never a write destination, and not a row of the library matrix.

## Library Endpoints

The read surface of the coverage matrix. Propagation, removal, and backups have
their own routes under `/api/library/`; the contracts in
`@mangostudio/shared/library` are the source of truth for all of them.

| Method | Path                                  | Auth | Purpose                          |
| ------ | ------------------------------------- | ---- | -------------------------------- |
| `GET`  | `/api/library/resources`              | Yes  | Scan result, filtered            |
| `GET`  | `/api/library/resources/:key`         | Yes  | One resource                     |
| `GET`  | `/api/library/resources/:key/content` | Yes  | One copy's text, size-bounded    |
| `GET`  | `/api/library/locations`              | Yes  | Location status per scanned root |
| `GET`  | `/api/library/targets`                | Yes  | Target registry (matrix columns) |
| `POST` | `/api/library/rescan`                 | Yes  | Rescan, optionally forced        |
| `GET`  | `/api/library/settings`               | Yes  | Settings snapshot per target     |
| `GET`  | `/api/library/settings/compare`       | Yes  | Rough concept comparison         |

### Resource Filters

`GET /api/library/resources` returns `{ resources, unreadableEntries }` and
accepts four filters, which fall into two groups:

| Query      | Narrows                          | Notes                              |
| ---------- | -------------------------------- | ---------------------------------- |
| `kind`     | `resources`, `unreadableEntries` | Where the scan looked              |
| `location` | `resources`, `unreadableEntries` | Where the scan looked              |
| `target`   | `resources`                      | Coverage of one target             |
| `state`    | `resources`                      | Coverage state **within** `target` |

`unreadableEntries` holds on-disk names that fail the library slug pattern, so
they were never resolved into resources. They have no coverage, and `target` and
`state` therefore leave them untouched — filtering them out would hide the very
names the channel exists to report.

**`state` requires `target`** and returns `400 VALIDATION` without it. On its own
`state` meant "some target has this state", which matches nearly the whole
library: most targets read none of a given location, so almost every resource is
`absent` for at least one of them.

### Settings Field Presentations

Every field in a `/api/library/settings` snapshot carries a `presentation`:

| Presentation | Meaning                                                                                   |
| ------------ | ----------------------------------------------------------------------------------------- |
| `value`      | The value, with the home directory relativized to `~`                                     |
| `redacted`   | A leaf whose key or value looked credential-shaped                                        |
| `omitted`    | The **root** of a subtree the snapshot never walks — session state, caches, telemetry ids |

An `omitted` marker carries no value, hash, or child count, and the walk stops at
the root it marks — one marker per omitted key, at whatever depth or array index
that key occurs, regardless of how large the subtree beneath it is. A document
that repeats an omitted key across many entries therefore yields many markers,
but never more than it has keys. A setting that is simply not configured produces
no field at all, which is why the marker exists: "no such setting" and "hidden on
purpose" are different answers.

## Machine Endpoints

The hub's own host: what process is serving, whether a service unit keeps it
alive, doctor results, configuration, and update actions.

| Method | Path                   | Auth | Purpose                                                                            |
| ------ | ---------------------- | ---- | ---------------------------------------------------------------------------------- |
| `GET`  | `/api/machine/status`  | Yes  | Hub process, service unit, sibling runtime, host slot, actions                     |
| `GET`  | `/api/machine/update`  | Yes  | Hub update availability                                                            |
| `GET`  | `/api/machine/doctor`  | Yes  | Doctor rows with warning and failure counts                                        |
| `GET`  | `/api/machine/logs`    | Yes  | Tail of the log file the running instance writes                                   |
| `POST` | `/api/machine/restart` | Yes  | Restart the server the way it was started (`202`)                                  |
| `POST` | `/api/machine/service` | Yes  | `{ "action": "install" \| "uninstall" }` the service (`202`)                       |
| `POST` | `/api/machine/config`  | Yes  | Enable environment installs with `{ "environments": { "installsEnabled": true } }` |
| `POST` | `/api/machine/upgrade` | Yes  | Upgrade request: optional `channel`, `version` (stable), `sha` (canary), `restart` |

`doctor` takes `?sections=environments,library` — core checks always run, and
these two spawn probes, so a caller opts into them. An unknown section is `422`
`VALIDATION`. Its rows are scoped to the signed-in account: MCP servers,
connectors and skill toggles belong to a user, not to the machine, so one
account's page never names another's. `mangostudio doctor` is unscoped — it runs
at the machine's own keyboard and reports on the whole install.

Each doctor row is `{ label, status, detail }` in English, the text the CLI
prints. A row from a keyed check also has `labelKey`, `detailKey` and `params`
(string values): the page looks the keys up in its own dictionary
(`environments.machine.doctor.checks`) and fills in `params`, and shows the
English `label` / `detail` for a key it does not know or a row without keys
(a hub older than the keys sends none, so the fields stay optional on the wire).
Every check this hub builds is keyed. A few values stay as the hub wrote them,
because the hub has no code to word them from: the install manager's name, the
MCP probe's outcome sentence, and the joined sentences of a version manager
with several findings. A key is a wire identifier: add a new one
rather than renaming one in use. `logs` takes `?tail=` between 1 and 2000, defaulting to 200. It
reads a bounded suffix of the file rather than the whole of it, so a log whose
lines are unusually long can answer with fewer lines than were asked for;
`truncated` says whether the file holds more.

API keys cannot read `GET /api/machine/logs`: the log covers every account of the hub,
and any key gets `403` `API_KEY_SCOPE_FORBIDDEN`.

Machine action POSTs and `GET /api/machine/logs` are loopback-only — the log is the process's
raw output, unredacted. A request from anywhere else is `403`
`PERMISSION_DENIED` with `details.reasons` naming which check failed — the same
guard shape the environment installs use. "Loopback" means the socket peer,
unless `trustProxy` is on: behind a reverse proxy the peer is the proxy for every
caller, so the forwarded client is what the guard reads there. See
[Trusting proxy headers](../operations/deployment.md#trusting-proxy-headers). An action that does not apply to how
this hub is running is `409` `UNSUPPORTED` with `details.reason` and
`details.command`: a foreground server, a Windows task asked to restart itself, a
unit that is already installed or not installed at all, a platform with no
user-level supervisor, a supervisor that could not be read, or an auth secret that
lives only in this process's environment where a unit could not find it. Restart and service actions
answer `202` on success; when the work would stop the process serving the request
it runs after the response has left. `details.command` is the CLI line to run
instead, which is what the "This machine" page shows when it is refused.

The `202` body is `{ accepted, outcome, unit? }`. `outcome` is a code —
`restarting-service`, `restarting-detached`, `service-installed-handover`,
`service-installed`, `service-removing` or `service-removed` — and `unit` names
the supervisor unit when the outcome is about one. No prose: the hub does not
know the locale of the browser that asked, so the page words each code from the
i18n dictionaries.

`POST /api/machine/config` returns `MachineConfigWriteResponse` with HTTP 200. `POST /api/machine/upgrade` streams progress over SSE; it uses `MachineUpgradeBodySchema` from `apps/shared/src/updates/schemas.ts`, while configuration uses `MachineConfigWriteBodySchema` from `apps/shared/src/machine/schemas.ts`.

## Upload Endpoints

| Method | Path               | Auth | Purpose                                       |
| ------ | ------------------ | ---- | --------------------------------------------- |
| `POST` | `/api/upload/chat` | Yes  | Attach a file to a chat                       |
| `POST` | `/api/upload`      | Yes  | Store one image, tied to no chat and no owner |

Both take `multipart/form-data` and refuse a file over 20 MB with 422.

`/api/upload/chat` needs the fields `chatId` and `file`, and answers `{ attachment }`
(`UploadChatAttachmentResponseSchema` from `@mangostudio/shared/chat`). Send the `id` of the attachment in
`attachmentIds` of the next turn. An empty file, an unsupported type or an extension that does not
match the content answers 400; a chat of another account answers 404. See
[Attachments](../features/attachments.md).

`/api/upload` needs the field `image`, and answers `{ "imageUrl": "/uploads/<name>" }`.

## Static Files

| Method        | Path                | Auth | Purpose                    |
| ------------- | ------------------- | ---- | -------------------------- |
| `GET`         | `/images/:filename` | Yes  | Serve generated images     |
| `GET`, `HEAD` | `/uploads/:path`    | Yes  | Serve uploaded attachments |

Both take the session cookie or an API key. A chat attachment, or an image in the gallery, is served
to its owner only; another account gets the 404 of a missing file. Files without a recorded owner are
served to every signed-in account that has the URL: images from `POST /api/upload`, an image whose
turn is still running, and images from before the gallery kept a record. Responses carry
`Cache-Control: private, no-cache` and an `ETag`, so a browser asks again before it shows its copy.

## Error Response Format

All API errors follow the `ApiErrorResponse` shape:

```json
{
  "error": "Chat not found",
  "code": "NOT_FOUND"
}
```

`error` carries the human-readable message and `code` one of the constants below; the HTTP status is on the response itself. Field-level failures may add an optional `details` map.

Streaming errors use `SSEErrorEvent`:

```
data: {"type":"error","error":"Provider API error","done":true}
```

### RFC 9457 Problem Details

Error responses are content-negotiated. `ApiErrorResponse` stays the default, so
a client that sends nothing, `*/*`, or `application/json` keeps the body above.
A client that names `application/problem+json` in `Accept` receives the same
failure as an [RFC 9457](https://www.rfc-editor.org/rfc/rfc9457) problem
document instead:

```http
GET /api/chats/does-not-exist
Accept: application/problem+json, application/json;q=0.9
```

```http
HTTP/1.1 404 Not Found
Content-Type: application/problem+json;charset=utf-8
Vary: Accept
```

```json
{
  "type": "https://mangostudio.dev/problems/not-found",
  "title": "Not found",
  "status": 404,
  "detail": "Chat not found",
  "code": "NOT_FOUND"
}
```

Both representations are rendered from one classification, so nothing but the
spelling changes:

- the HTTP status is identical, and `status` always equals it;
- `code` is the same constant, carried as an RFC extension member;
- `detail` is the same string `error` would have carried, redacted the same way;
- `details` is carried across unchanged when the endpoint reports one;
- `type` is a stable public identifier per error code — compare it, do not
  dereference it. Bodies with no recognized code use `about:blank`;
- `instance` is never emitted; MangoStudio has no public request identifier.

Responses that participate carry `Vary: Accept` under either representation, so
a shared cache cannot serve one client the other's body.

Two things stay outside the negotiation. SSE keeps `SSEErrorEvent` — it is a
stream of events, not an HTTP error response. And a handful of endpoints answer
a 4xx with an error _plus_ domain data, such as an install refusal carrying its
`recipe`; those keep their documented shape under either `Accept`, because the
conversion is defined only over bodies that are exactly an `ApiErrorResponse`.
RFC 9457 would permit those fields as extension members — the same mechanism
`code` and `details` already travel on — but converting a body this contract
does not describe would mean minting a private extension per endpoint, so those
responses are left alone instead.

`Accept: application/problem+json;q=0` explicitly opts out. When both media
types are named, the higher `q` wins.

The generated OpenAPI document at `/scalar/json` lists both media types on every
error response that participates, and publishes the schema as
`components.schemas.ProblemDetails`.

### Common Error Codes

| Code                           | HTTP Status           | Meaning                                                                                                                                                    |
| ------------------------------ | --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `UNAUTHORIZED`                 | 401                   | Missing or invalid session                                                                                                                                 |
| `SIGN_UP_CLOSED`               | 403                   | The hub has an account and its configuration does not open sign-up                                                                                         |
| `OWNERSHIP`                    | 403                   | Resource not owned by the user                                                                                                                             |
| `NOT_FOUND`                    | 404                   | Resource does not exist                                                                                                                                    |
| `VALIDATION`                   | 400/415/422           | Invalid request body or semantics                                                                                                                          |
| `RATE_LIMITED`                 | 429                   | Too many requests (see `Retry-After`)                                                                                                                      |
| `INTERNAL`                     | 500                   | Unexpected server error                                                                                                                                    |
| `PROVIDER_ERROR`               | 400 / 500 / 502 / 503 | Upstream model provider failed/unavailable                                                                                                                 |
| `PROVIDER_CREDENTIAL_REJECTED` | 502, stream           | A provider answered 401 or 403 to a connector's key; fix that connector in Settings (`POST /api/respond`, stream error events and failed subagent results) |
| `ENVIRONMENT_UNAVAILABLE`      | 503                   | The target environment's runtime cannot be reached (`details.reason`; `Retry-After` when a retry is scheduled)                                             |
| `GITHUB_WRITE_FAILED`          | 409 / 500             | A pull request was not opened, marked ready or checked out (`details.operation`; `details.reason` when a person can act on the cause)                      |
