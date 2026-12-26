# Realtime Invalidation Channel

MangoStudio exposes an authenticated WebSocket at `/api/ws` so browser tabs can
learn that cached data may be stale. The channel carries invalidation signals
only. HTTP endpoints remain the source of truth for reading and writing entity
data, and clients respond to an invalidation by refetching the affected query.

## Boundaries

- The endpoint accepts Better Auth cookie sessions only. API keys are rejected.
- Messages never contain settings values, chat records, Git output, or other
  entity payloads.
- Delivery is user-scoped and topic-filtered.
- The bus is in-process, with no persistence, replay, or cross-worker fan-out.
- A WebSocket outage must not prevent ordinary HTTP reads or writes.

The shared schemas and helpers live in `apps/shared/src/realtime/`. The
WebSocket bridge is
`apps/api/src/modules/realtime/http/realtime-routes.ts`, and producers publish
through `apps/api/src/services/realtime/realtime-bus.ts`.

## Connection Lifecycle

1. The upgrade resolves a Better Auth cookie session and validates a present
   `Origin`.
2. The socket claims one of the authenticated user's connection slots.
3. The route subscribes to the user-scoped bus.
4. The server sends `{"type":"ready"}`. Clients must not subscribe before this
   message.
5. Subscribe messages authorize each requested topic. Only newly accepted
   topics are added to the socket's active set. When at least one requested
   topic is active afterward (newly activated or already active), the server
   sends `{"type":"subscribed","topics":[...]}` with that effective active
   subset so clients can refresh behind that barrier — including idempotent
   re-subscribe of an already-active set.
6. A bus event is forwarded only when its user id matches the socket's bus
   subscription and its topic is active on that socket.
7. Close and failure paths idempotently remove the bus listener and connection
   slot.

The listener is registered before `ready`, so an acknowledged connection
cannot miss an event between readiness and bus registration.

## Authentication And Origins

The browser handshake uses the existing Better Auth session cookie. The socket
state retains only the trusted user id and connection bookkeeping; it does not
retain the cookie, session token, request headers, or API-key material.

A request carrying `x-api-key` is not accepted even if the key could resolve to
a user. Missing or disallowed authentication receives an `UNAUTHORIZED` error
message followed by close code `4401`. That close code is the stable signal for
clients to stop reconnecting and return to the normal authentication flow.

The session is checked at the handshake and then followed for as long as the
socket is open. When it is revoked or expires, the hub closes the socket the
same way, with the `UNAUTHORIZED` message and `4401`. The terminal socket and
the event streams of cookie-authenticated routes are tied to their session too;
a stream ends with an `UNAUTHORIZED` error event. `SessionConnections` in
`apps/api/src/plugins/session-connections.ts` holds the open connections, and a
Better Auth hook in `apps/api/src/auth.ts` reports every deleted session to it.
Sockets of the user's other sessions and requests made with an API key are not
affected.

A password change that ends the other sessions also replaces the caller's own, so
the tab that asked gets `4401` too. The client therefore reads the session again
before it leaves for `/login`. When the browser holds a new one that works,
`onSessionReplaced` in `apps/frontend/src/lib/auth-navigate.ts` tells the mounted
subscriptions and terminals to open again, and the user stays on the page. The
answer with the new cookie can arrive after the close, so the change runs inside
`replaceSession`, which makes that check wait for it.

When `Origin` is present, it must match either a configured CORS origin or the
public Better Auth origin. A disallowed browser origin closes with `4403`.
Absent `Origin` is accepted for non-browser diagnostics, which must still
provide a valid cookie session.

## Protocol

Client messages:

| Type          | Shape                                          | Behavior                                                            |
| ------------- | ---------------------------------------------- | ------------------------------------------------------------------- |
| `subscribe`   | `{"type":"subscribe","topics":["settings"]}`   | Authorizes and activates recognized topics; acks with `subscribed`. |
| `unsubscribe` | `{"type":"unsubscribe","topics":["settings"]}` | Removes recognized topics; repeated calls are safe.                 |
| `ping`        | `{"type":"ping"}`                              | Receives `{"type":"pong"}`.                                         |

A subscribe or unsubscribe message contains 1–32 topics. Each topic is 1–256
characters. The first malformed message receives a `VALIDATION` error; a
second malformed message on the same socket closes it with `4400`.

Server messages are `ready`, `subscribed`, `pong`, `invalidate`, or the shared
`ApiErrorResponse` shape extended with `type: "error"`.

Git topic authorization can await ownership before activation. Invalidations
published in that window are not delivered; clients must treat HTTP as the
source of truth and refresh relevant queries after `subscribed` (and after
`ready` on connect/reconnect).

### Topics

| Topic           | Authorization                    | Optional scopes                                                         |
| --------------- | -------------------------------- | ----------------------------------------------------------------------- |
| `settings`      | Any authenticated cookie session | `app`, `provider`, `tool`, `agent`, `mcp`, `models`, `tool-identity`    |
| `environments`  | Any authenticated cookie session | None                                                                    |
| `activity`      | Any authenticated cookie session | None                                                                    |
| `chats`         | Any authenticated cookie session | None                                                                    |
| `chat-activity` | Any authenticated cookie session | None                                                                    |
| `git:<chatId>`  | The user must own `<chatId>`     | `state`, `stashes`, `branches`, `history`, `commits`, `diffs`, `github` |
| `repo:<key>`    | Any authenticated cookie session | `state`, `stashes`, `branches`, `history`, `commits`, `diffs`, `github` |

`activity` is one topic for every activity kind rather than one per producer.
The feed is a single query, so a per-kind topic would only ever fan back into
the same invalidation. It is published from the activity recorder
(`apps/api/src/modules/activity/application/record-activity.ts`), not from the
seven emission seams, so a new kind cannot ship a row nobody is told about.

`chats` means a chat the account can see changed: it was created, edited,
deleted, moved in the list because `chats.updatedAt` advanced, or started to
answer. It has three readers. The chat list is one. The open transcript is the
other: a page that did not start a turn (a reload, a second tab, another device)
reads the question and the unfinished reply on the frame of the start, and the
finished reply on the frame of the end. While a reply it does not stream is
unfinished, that page also reads the transcript every 15 seconds, so a dead
socket delays the answer and cannot lose it. No frame is sent per streamed
piece. The gallery is the third: a turn's images are listed when it ends and go
with their chat, so a frame reads a gallery on screen again and drops one that is
not, which its next visit reads anew. It is a separate topic because both the list and the feed refetch on
every frame they receive; on one shared topic a git commit refetched the chat
list and a cancelled turn refetched the feed, each answered with what the tab
already had. The API publishes it through `publishChatListInvalidation`
(`apps/api/src/services/realtime/chat-list-invalidation.ts`). Whoever moves
`chats.updatedAt` announces it from the same place, `updateChatAfterTurn` and
`persistImageTurn` in
`apps/api/src/modules/generation/infrastructure/conversation-persistence.ts`.
`persistTextTurnStart` and the turn resume announce a start; chat create, update
and delete, which do not move that column, publish on their own. So does a revert
of a turn's files, because a page reads its todos and its Revert buttons again on
the same frames, and a steer once it is stored, because a page that does not
stream the turn has no other way to hear of the text.
`chat-list-signal-boundary.test.ts` enforces both.

`chat-activity` means the answer of `GET /api/chats/activity` changed: a live turn started or
ended, or it began or stopped waiting for the person. A wait changes no chat, so it has its own
topic and never refetches the chat list. The active-turn registry
(`apps/api/src/modules/generation/application/active-turn-registry.ts`) publishes it through
`publishChatActivityInvalidation`, so a turn that ends in any way announces it and takes its waits
with it. The sidebar reads the list again on each frame and after each `subscribed` ack, which
covers a hub restart. When the open chat starts or stops waiting there, a page that does not
stream its reply reads that transcript again, so the approval or question shows at once.

`repo:<key>` is the repository-wide counterpart of `git:<chatId>`. A git or
GitHub write publishes the same scopes on both: the per-chat frame reaches the
chat that wrote (and, for GitHub writes, chats bound to the same workdir), and
the repo frame reaches every chat of the account in the same repository, linked
worktrees and subdirectories included. The two are published side by side rather
than one replacing the other so an older tab, which never learns a key, keeps
working off `git:<chatId>`; a newer tab that holds both coalesces the pair into
one refetch. Every write path publishes it: the git write service, worktree
administration, the GitHub writes, file mutations by a turn's tools, reverting a
turn's files and turn completion, external agents included (`apps/api/src/modules/git/application/repo-invalidation.ts`).

The key is an opaque digest (URL-safe, at most 64 characters) of the environment
id and the repository's resolved common directory, the same scope that
serializes repository mutations (`resolveRepoLockScope`). Git resolves the
toplevel and the common directory, so symlinks and worktrees map to one key, and
the runtime's path semantics fold case where its filesystem does; a stored
workdir string never decides it. No path crosses the socket. The hub hands the
key to clients as `repoKey` on `GET /git/state` and on each batched summary; a
client never derives one. When the key cannot be resolved the field is absent
and the client keeps the per-chat topic only.

The topic needs no ownership check: the key names nothing the user could
enumerate, and a repo frame is published to the bus under the id of the user
whose write it was, so a socket receives repo frames for its own account's
repositories only. Subscribing to a key that matches none of them is a topic
that never fires. A malformed key returns `UNSUPPORTED`, and so does a hub that
predates the topic, which is why a client must keep working off `git:<chatId>`
when a `repo:` subscription is refused.

Foreign Git topics remain unsubscribed and return the same non-enumerating
`NOT_FOUND` response as an unavailable topic. Unknown topic grammars return
`UNSUPPORTED`.

A scope is not owned by whoever mounts the topic. `tool-identity` rides the
`settings` topic because it is one more per-user preference store, but tool
avatars are drawn on environments, library, MCP, and chat surfaces, so its
subscriber lives with the identity query.

The other sections have one subscriber, mounted with the signed-in app state
(`useSettingsRealtimeInvalidation`), because a chat reads agents, models and
settings as much as the settings pages do. A frame refetches only the query
families of the sections it names, and only those on screen; the rest are marked
stale.

`models` means the models or connectors an account sees changed: a connector was
added, removed or signed in again, its enabled models were switched, or a key in
`config.toml` changed (noticed when the hub next reads that file for a request).
A connector with no owner is shared, so the hub broadcasts its frame to every
user (`publishModelCatalogInvalidation`).

### Writer identity

Delivery is per user, so a tab receives the invalidation its own write caused
alongside every other tab's. For optimistic data that echo is not harmless: a
debounced auto-save can land the server's echo while the user is still editing
the same control, and refetching then replaces what they are typing.

A `settings` invalidation therefore carries an optional `writerId`. Each browser
tab picks one id per page load (`apps/frontend/src/lib/realtime/writer-id.ts`)
and sends it in the `x-mangostudio-writer-id` header on its app-settings, agent,
MCP server and connector writes; the API copies it onto the event
(`publishSettingsInvalidation`). A tab skips the `app`, `agent`, `mcp` and
`models` sections of an event that names its own id, since its own mutation
already refreshed them, and applies every other event at once. The id is generated by the tab rather than issued at subscribe so a write
made before the socket is acknowledged, or across a reconnect, still compares
equal.

The field is a correlation token, not an identity: the hub relays it to the same
user's sockets only and never trusts it for anything else. An id that fails
`RealtimeWriterIdSchema` is dropped from the event rather than failing the save.
An event with no `writerId` — a hub-originated invalidation such as library
detection landing, an API-key write, or a hub that predates the field — is
treated as another tab's, so the tab refetches. That costs at most one redundant
read and never a stale view. Only the `settings` topic carries the field; the
`chats` and `activity` topics have no suppression to replace.

The header is also a CORS-listed request header, so it is a deploy-order rule in a
split deployment (the bundle on another origin, see
[Serving the bundle from another origin](frontend-build.md#serving-the-bundle-from-another-origin)):
**upgrade the API before the bundle.** A new bundle sends `x-mangostudio-writer-id`
on every app-settings write, and an API that predates it does not list the header in
`Access-Control-Allow-Headers`, so the browser fails the preflight and the save is
refused. The same-origin binary ships both together and is not affected. The header
is not gated on hub capability: a tab only learns what the hub supports after the
socket acknowledges a subscribe, and a write made before that would still go out
without the gate.

## Limits And Close Codes

The root Elysia server applies transport limits to every WebSocket route:

| Limit                 | Value  |
| --------------------- | ------ |
| Idle timeout          | 60 s   |
| Maximum payload       | 16 KiB |
| Backpressure buffer   | 64 KiB |
| Backpressure behavior | Close  |

The realtime route additionally allows at most 8 connections per user, 20
application messages per second per socket, 20 pending application messages
per socket, and 64 active topics per socket. Message-rate accounting happens
on admission, before a message is queued for serialized handling, so slow
subscribe authorization cannot reset the rate window or retain unbounded work.
A subscribe operation that would exceed 64 topics is rejected atomically.
The pending-message cap bounds queued client messages awaiting that handler,
not raw WebSocket transport frames.

| Close code | Meaning                                  |
| ---------- | ---------------------------------------- |
| `4400`     | Repeated invalid client message          |
| `4401`     | Missing or disallowed authentication     |
| `4403`     | Disallowed browser origin                |
| `4429`     | Connection, message-rate, or queue limit |
| `1011`     | Unexpected server failure                |

Exceeding the active-topic limit returns `RATE_LIMITED` without closing the
socket. Connection, message-rate, and pending-message-queue limits close with
`4429`.

## Degradation And Recovery

Events published while a socket is disconnected are lost by design. On
connection or reconnection, the client must treat its cache as potentially
stale and refresh relevant HTTP queries after receiving `ready`. After
subscribing to additional topics, refresh again after `subscribed`. Reconnects
must use bounded backoff and must stop on `4401`, unless the browser turns out
to hold a new session.

When a client that was connected fails its first retry, the page says that the hub does not answer
(`HubNotice`), until the socket is ready again. A client that never connected says nothing: behind a
proxy without WebSockets the page still works. A chat message that got no answer goes back into the
composer, and a reply that was cut off says so; the read after `subscribed` brings the stored one,
or takes the message out of the composer when the hub had it after all.

A known gap: after a laptop wake, a socket sitting in a 30 s backoff is not
short-circuited by `online` or `visibilitychange`. TanStack Query's
`refetchOnReconnect` already covers freshness in that window, so the socket
reconnecting a few seconds later costs nothing observable.

The bus only reaches sockets in the current API process. Deployments with
multiple API workers require an external fan-out layer before they can promise
cross-worker delivery. Until then, realtime is a cache-freshness optimization,
not a consistency or durability boundary.

## Browser Client

The browser half lives in `apps/frontend/src/lib/realtime/`:
`realtime-client.ts` owns the connection, `parse-server-message.ts` narrows
inbound frames, and `use-realtime-invalidation.ts` is the React entry point.

One socket serves the whole tab. `getRealtimeClient()` creates it lazily on the
first subscribe, so a tab that mounts nothing never opens a connection.
Topics are ref-counted: many components may hold the same topic, and the
server-side subscription is dropped only once the last one releases it.

`useRealtimeInvalidation(topic, onSignal)` subscribes for the lifetime of a
component and hands every signal to a callback. Callers invalidate with their
own query client, so the module carries no query-key or topic knowledge.
The two signals are `{ type: 'invalidate', message }` and
`{ type: 'subscribed', requestedAt }`, where `requestedAt` is when the frame that
asked for the topic was sent.

`subscribed` is the assume-stale barrier. Because events published while a
socket was down are lost, an ack — on first connect, on reconnect, and on an
idempotent re-subscribe — means anything cached for that topic may predate the
subscription and should be refreshed. The client also sends it, without
`requestedAt`, to a listener that returns to a lingering topic which had an event
while nobody listened: no frame is sent then, so no ack comes. There is no separate `ready` signal:
every topic that can receive an invalidation is acked, so one would only cause
a second refresh.

Client rules the module enforces:

| Rule                  | Behavior                                                                                                                   |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| No frame before ready | Sends are gated on the protocol phase, not `readyState`, which also spans OPEN-before-`ready`.                             |
| Batched subscribes    | Same-tick adds coalesce into one frame, chunked at 32 topics.                                                              |
| Rejected topics       | A topic answered with an `error` instead of an ack is terminal for that socket and retried on the next connect.            |
| Topic limit           | A `RATE_LIMITED` error refuses a whole frame, so its unacked topics are resent after the next linger reconcile frees room. |
| Linger                | Dropping the last listener starts a single-shot ~5 s reconcile, so StrictMode churn costs no frames.                       |
| Heartbeat             | One timer at `REALTIME_IDLE_TIMEOUT_SECONDS / 2.5`; a missed pong forces a reconnect. Any inbound frame is proof of life.  |
| Backoff               | 1 s→30 s with half jitter, reset only after 10 s of proven stability rather than on `ready`.                               |

Git state subscribes to two topics per surface. The git panel holds
`git:<chatId>` and, once the cached `GET /git/state` carries a `repoKey`,
`repo:<key>`. The sidebar holds one `repo:<key>` per repository among the rows in
view (`useRepoRealtimeInvalidation`), capped at a quarter of the socket's 64 active
topics (`MAX_REALTIME_ACTIVE_TOPICS`). A fast scroll holds the set it left, still
lingering, beside the set it reached, and both sit next to every other topic the tab
holds; the hub refuses a frame that would pass 64. The sidebar releases a topic when
its last row leaves the view. A repo
frame invalidates the per-chat git queries of every cached chat in that
repository, found by the `repoKey` on its badge.

Frames that describe one write are merged before they touch the cache
(`git-invalidation-coalescer.ts`). A fixed 50 ms window collects the chat frame,
the repo frame and every chat the repo frame fans out to, merges scopes per chat,
and applies all chats in one synchronous pass, so the summary batcher sends a
single `POST /git/state/batch` for the whole repository instead of one request
per chat; the GitHub panel's queries, which are not a chat's, are invalidated once
for the window. The `subscribed` ack on a repo topic skips only entries read after
its subscribe frame was sent, since a write between an earlier read and the hub
processing the frame is in neither. A read that supplied the repo key predates the
frame, so a mount's first ack refetches it. An older hub
answers a `repo:` subscription with `UNSUPPORTED`; that topic is dropped for the
socket and the `git:<chatId>` path is unaffected.

The heartbeat is derived from the shared idle timeout so the ping cadence and
the window it must beat cannot drift. It also acts as a liveness watchdog: it is
what detects a half-open socket after a laptop sleep, where `onclose` never
fires.

Backoff is gated on stability, not on `ready`, so a server that acknowledges a
connection and then drops it — eight tabs against the per-user connection limit
— still escalates instead of hot-looping.

Close-code policy:

| Close code                | Client behavior                                                                                                                   |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `4401`                    | Stop and discard the tab singleton. Read the session again: with a new one, subscribe on a fresh socket; without, go to `/login`. |
| `4403`, `4400`            | Stop permanently; reconnecting replays the same rejection.                                                                        |
| `4429`, `1011`, transport | Reconnect with backoff; `4429` starts at the ceiling.                                                                             |

## Adding A Topic

Extend the channel in this order:

1. Add the topic grammar, scopes, helpers, and TypeBox coverage under
   `apps/shared/src/realtime/`.
2. Define the route-side authorization rule. Every resource-scoped topic must
   verify ownership without revealing whether a foreign resource exists.
3. Publish invalidations from the application mutation path only after the
   mutation succeeds.
4. Add real-server tests for authorization, same-user delivery, cross-user
   isolation, unsubscribe, and cleanup.
5. Map the invalidation to HTTP query refreshes in the frontend. Do not add
   entity payloads to the WebSocket message.
6. Update this document and its Portuguese mirror.

Filesystem watchers and entity synchronization do not belong in this channel.
Neither does terminal I/O: interactive sessions ride their own route,
`/api/terminal/:id`, with per-socket flow control, because the socket options
this channel shares close a connection on backpressure rather than throttle it
(see [terminal.md](../features/terminal.md)).
