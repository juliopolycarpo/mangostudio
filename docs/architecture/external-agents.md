# External Agents

An **external agent** is a vendor CLI — Codex, Cursor, Claude Code, the Antigravity CLI — that MangoStudio hosts
rather than reimplements. When one runs a turn, the vendor owns everything that matters:
authentication, model choice, context, tools, permissions, sandboxing, approvals and its own
session state. MangoStudio discovers the CLI in the user's selected environment, spawns it
through the runtime, relays input, renders normalized events, forwards approvals, and cancels.
Nothing more.

**Cursor is external-only.** It was briefly reachable both ways — here, and as a
MangoStudio-owned provider that picked the model, declared the tools, executed them and enforced
permissions. Those are opposite ownership models, and one vendor answering to both in one selector
is how a tool ends up executed by whichever side assumed the other owned it. The provider is
deprecated and refuses every turn; [`../providers/cursor.md`](../providers/cursor.md) records why
and what a chat still carrying a `cursor/*` model does.

**The Antigravity CLI is a runner, never a provider.** It is hosted as `agy acp`, the ACP surface
Google documents for third-party clients. No `AIProvider` serves it and no code path reads its
credentials or calls Google's model APIs on its behalf.

## The invariant

> **External agents never own MangoStudio tools. They use their own tools, and MangoStudio only
> surfaces them in the interface.**

External tool activity is _observational_. It is rendered and persisted; it never enters
MangoStudio's tool registry, executor, permission engine, workdir policy or budget accounting.
This is why the event contract calls them `activity` rather than `tool` — the name is the same at
every call site, so nothing reads as executable that is not.

Two concrete ways this could be violated, both closed by construction:

1. A vendor can send a **request asking the client to execute a tool**. Codex's `item/tool/call`
   is exactly that, and its handshake offers no way to decline it in advance. It is answered with
   a protocol error, always.
2. External assistant text persisted as an ordinary `text` part would be **replayed into
   MangoStudio's own model context** on a later internal turn — the vendor's claims inherited as
   MangoStudio's own prior output, while the external activity that produced them is dropped.
   One runner kind per chat removes the possibility rather than mitigating it.

## Ownership

| Concern                               | Owner            | Notes                                                                                                    |
| ------------------------------------- | ---------------- | -------------------------------------------------------------------------------------------------------- |
| Vendor authentication and credentials | Vendor CLI       | MangoStudio never holds, forwards or renews a vendor credential. Sign-in happens in the user's terminal. |
| Model choice and reasoning effort     | Vendor CLI       | Catalogs come from the adapter or the live session, never from a hub-side table.                         |
| Tool definitions and execution        | Vendor CLI       | MangoStudio's registry is not offered to it and its tools do not enter ours.                             |
| Permission decisions and sandboxing   | Vendor CLI       | MangoStudio picks a configuration the adapter said it supports and forwards the user's answers.          |
| Conversation state and continuation   | Vendor CLI       | The vendor's session handle is server-owned; no client request writes it.                                |
| Discovery of the CLI                  | Runtime          | The binary, its version and its status command all live on the machine the runtime runs on.              |
| Product copy, policy, caching, authz  | Hub (`apps/api`) | Which targets exist, what they are called, who may ask, and how long an answer may be reused.            |
| Contracts                             | Shared           | Schema-first in `apps/shared/src/external-agents/`, browser-safe, imported by hub, runtime and frontend. |
| Transcript, rendering and persistence | Hub + frontend   | The normalized event stream is stored and drawn; it is never fed back to a MangoStudio model as context. |

## Execution admission

Adapter support, runtime consent and OS identity isolation are separate proofs. A Local runtime
may attest `single-user-host` only after one authenticated MangoStudio user connects successfully.
A deleted account stops counting. If a second user appears, the hub closes every attested Local
connection before continuing without an attestation. Ordinary Local runtime features remain
available, but external agents stay hidden because the credential home is no longer proven to belong
to one MangoStudio user.

Workspace access is independently fail-closed. Before an adapter can launch, the runtime requires
canonical directory paths and asks its host to authorize each one. It asks at open, for every extra
root, and for a workspace-scoped session listing. Every host applies one policy: a workspace is
authorized only when a chat owned by the connection's user, on the connection's environment,
already stores that exact canonical `workdir`. The CLI/setup stand-in user `local` and a connection
with no bound user are never authorized.

The stored `workdir` is the runtime's own canonical path. `workspace.validate` returns, as
`resolvedPath`, the directory canonicalized by the same function the runtime's external-agent
authorization uses (`canonicalize` in the Rust runtime), and
the hub stores that value. A workdir chosen through a symlink, or with different casing on a
case-insensitive filesystem, is therefore stored in the form the authorization later asks about.
Workdirs stored before this rule keep their lexical form until the user selects them again; the
hub cannot canonicalize them itself because the path belongs to the runtime's filesystem.

Every Rust runtime — Local, which the hub spawns as the `mangostudio-runtime` binary, and stdio,
WSL, SSH, container, HTTP or dial-in — asks back over its own hub session; Local's session is bound
to `{ userId, environmentId: 'local' }`. It
sends `hub.workspace.authorize` from the hub-served `mangostudio.hub` contract
(`apps/shared/src/runtime-contract/hub-contract.ts`, emitted as `generated/hub-catalog.json`) with
`{ canonicalPath, purpose: "external-agent" }`. The hub binds each session to the `(userId,
environmentId)` it recorded when it opened the connection. For a dial-in, that is the verified
pairing credential's own user and environment. The runtime never names a user. The hub validates
the params against the closed schema and refuses a mismatch with `INVALID_PARAMS`.

The Rust runtime validates the question and the answer against the embedded hub catalog. It
admits a workspace only on an explicit `{ "authorized": true }`, with a 5 s bound. A timeout, an
error, a closed session, a malformed result or a path the schema refuses is a denial. So is
`METHOD_UNSUPPORTED` from an older hub. That is also why the hub does not advertise the method in
its hello: a hub that cannot answer already fails closed. Hosts without an authorization source
deny every workspace.

**Opening a session is the only place a workspace root is authorized.** Turn configuration reaches
the vendor verbatim as its sandbox roots, so a turn may name a subset of the roots its session
opened with and never a root outside them — including one the host's own policy would otherwise
allow. An adapter that wants a wider set has to make the caller open a new session for it.

## Why a separate bounded context

An external agent is not an `AgentProfile` and not an `AIProvider`.

- An **`AgentProfile`** configures MangoStudio's own loop: a system prompt, a tool list, a model.
  Every field of it presumes MangoStudio decides what runs. None of those decisions exist here.
- An **`AIProvider`** serves _models_ through MangoStudio's agent loop — MangoStudio still owns
  the tools, the permissions and the turn. A vendor CLI owns all three itself.

Modelling either way would mean adding "…except when it is external" to every field, and the
first such exception that is forgotten is a MangoStudio tool executing on a vendor's say-so. The
separate context is what makes that unrepresentable.

The distinction is not about the vendor: serving ChatGPT models through MangoStudio's own loop
and hosting the Codex CLI are different products that happen to share a company.

The same holds for Google. The **Gemini provider** serves Gemini models through MangoStudio's own
loop, with an API key the user configured in MangoStudio. The **Antigravity CLI** is a separate
Google product that runs its own tools and signs in through its own account. Hosting `agy acp`
neither reuses the Gemini provider's key nor routes Gemini models through the CLI, and the CLI's
sign-in is never read: the OS keyring stays unread, so the only signed-out signal is the vendor
answering `session/new` with ACP's authentication-required error.

## One runner kind per chat

A chat's transcript has one owner for life. Switching between MangoStudio and an external agent
offers to continue in a **new** chat, carrying the environment and workdir but not the transcript.

The reason is mechanical rather than aesthetic. MangoStudio builds a model's context from the
`text` and `thinking` parts of the chat's history. External assistant text stored as a `text` part
would therefore be replayed to MangoStudio's own model as its own previous output, while the
`external_activity` parts that explain how it was produced are not part of that context at all.
The model would inherit "I did X" from a third-party process, with no record of how.

## Discovery

Answering _which external agents exist here, are they installed, are they signed in, and what can
each one do_ takes two tiers, in this order:

1. **The cheap pass** — the environment scanner that already runs for the Environments UI
   (`probing.agentClis`). It looks for the binary and its credential-adjacent files, is already
   cached and single-flighted, and decides whether a target is worth escalating.
2. **The authoritative pass** — the runtime's discovery operation, which runs the vendor's own
   structured status command and answers from the **adapter that would run the turn**. Where the
   two disagree, this one wins. `unknown` survives only when the status command is unavailable,
   times out, or returns something unrecognized. A live runtime consent refusal remains the
   authoritative `runtime-denied` result even when the handshake manifest was cached before the
   consent change.

The hub spawns no vendor CLI and keeps no second capability table.

`discoveryState` records probe certainty separately from installation, authentication and permission
support. An installed target with an inconclusive probe or absent version is `undetermined` and
remains tryable when its other checks allow it. Home, the selector and Settings show this uncertainty.
The field is optional for older runtimes; explicit refusals still make the affected target or
permission combination unavailable.

Sign-in has a third answer besides "read a file" and "ask the status command": **not probed**. The
Antigravity CLI keeps its credentials in the OS keyring, which MangoStudio never reads, and its
config home (`~/.gemini`) says nothing about whether anyone is signed in. Its detection definition
carries `AgentAuthDefinition::NotProbed` (`auth.kind: 'not-probed'` in the TypeScript mirror), the
cheap pass always reports `unknown` for it, and the hub's status mapping treats a missing config
home as `unknown` rather than `signed-out`. A signed-out account is learned only from the vendor's
answer to `session/new` (see "A turn that ends signed out").

Only a missing executable reads as `not-installed`. The SDK's launcher port has two errors for a
child that never started, and its version probes treat them differently: `Error::ProgramNotFound`
means the program does not exist and reads as "not installed", while `Error::Launch` means it is
there and would not start, and the probe returns it from `discover` as an error. The runtime's
launcher (`adapter/launcher.rs`) says which one it is, from the OS error alone; nothing is recorded
on the side. It returns `ProgramNotFound` exactly when this rule says the program is missing, and
`Launch` (naming the OS error, from structured values only) for every other failure:

- ENOENT, ENOTDIR or an absent `PATH` is a missing program while the working directory still
  exists. The guardian reports `chdir` and `execve` failures through one errno pipe, so ENOENT
  raised from inside a program that does exist (its shebang interpreter or dynamic loader is gone)
  cannot be told from a missing program and also reads as `not-installed`.
- EACCES, ELOOP and ENAMETOOLONG come from resolving a path, and an unsearchable `PATH` entry
  raises them for a CLI that is installed nowhere. They count as a refusal only with evidence that
  the program exists: the explicit path (when the program name contains a separator) or at least
  one `PATH` candidate stats as an existing non-directory. Otherwise the program is missing. The
  check reuses the launcher's own candidate list and stats off the async threads.
- ENOEXEC, ETXTBSY, EMFILE, ENFILE, ENOMEM and a working directory that no longer exists are
  refusals whatever the filesystem holds.

`Backend::discover` (`adapter/backend.rs`) reads the harness's answer. A `Launch` error that carries
no child's cleanup control is a refusal. It returns an installed, `undetermined` descriptor with no
unavailable reason and no install remedy, plus `discovery.failureCode: "launch-refused"`, and the
runtime writes one `external_agent_launch_refused` warn line to stderr naming the target and the OS
error, never argv, the working directory or the environment. The OS error stays there: the wire
carries only the fixed code, and the user-facing copy is a translated string that does not quote
it. An error response would drop the target's row whenever another target in the same batch
answered. A `Launch` that carries a cleanup control is not a refusal, because that child may still
be running: the adapter kills and waits it, then the failure surfaces as before. Every other error
(a timeout, a closed link, a cancellation) also still fails the call.

That reading is sound because each harness's version probe is the only launch whose failure
reaches `discover` as an error (SDK 0.9.0):

| Harness     | Version probe                                                   | Later probes                                                                            |
| ----------- | --------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| Claude      | `ProgramNotFound` is not installed; any other error is returned | `--help` and `auth status` read any launch failure as "did not start" and degrade       |
| Codex       | `ProgramNotFound` is not installed; any other error is returned | the app-server handshake degrades to unknown auth on any error but a cleanup obligation |
| Cursor      | `ProgramNotFound` is not installed; any other error is returned | none; the floor check before an open skips on either launch error                       |
| Antigravity | `ProgramNotFound` is not installed; any other error is returned | none; the same ACP floor check as Cursor                                                |

Open and turn launches keep failing with `external_agent_launch_failed` for a `Launch`. A
`ProgramNotFound` on open or turn (an executable that vanished between the resolve and the spawn)
reaches the hub as `external_agent_not_installed`, the kind the runtime's own resolver answers for a
missing executable, which the hub already presents with the install remedy.

The code rides on `failureCode` instead of a new `unavailableReason` literal because the discover
result is a closed shape and the hub validates the whole reply. A hub released before the reason
existed would reject an unknown literal and degrade every target in the batch to the cheap pass. It
already accepts `failureCode`, so an older hub sees an installed, undetermined, selectable row (the
pre-reason behavior) and a newer hub on an older runtime sees the same row it always did.

The hub derives the reason `launch-refused` from that code, for an installed target that no adapter
reason or `not-installed` already explains, and marks the row `determined`: the refusal is the
answer, not a probe still in flight. The remedy is `none`, since the fix is on the machine (make the
file executable, or reinstall). Some refusals are transient (a descriptor limit, a busy file), so
the copy ends with "try again"; the discovery cache holds the row for its 30 second TTL, then the
next request probes again and the row clears once the program starts. The row is not selectable. A turn aimed at it fails the `unsupported`
preflight with `details.unavailableReason: "launch-refused"`, and the disclosure route answers 404
as it does for any unavailable row. An undetermined row with an empty matrix and no failure code
(a cold cache) keeps the "has not finished reporting what it can do here yet" answer.

On Unix the launcher's `PATH` walk follows glibc `execvp`. It goes on past a candidate that is
missing (ENOENT, ENOTDIR, ESTALE, ENODEV, ETIMEDOUT) or that the user may not execute (EACCES, a
directory they cannot search), and remembers an EACCES. Any other errno means a file was found and
stops the walk. If nothing ran, the remembered EACCES is the error reported, else the last one.
A non-executable `prog` early on `PATH` therefore no longer hides a working one later. Windows has
no runtime-side walk to align: `CreateProcessW` searches `PATH` itself and resolves a bare name
through `PATHEXT`, so a file without an executable extension is never a candidate and the program
is missing.

**Discovery is not free.** The authoritative pass is a subprocess on someone else's machine, so it
carries a stated budget: a per-call timeout, a cache TTL per (user, environment), a single-flight
so a burst of selector renders produces one probe, and a cap on concurrent discoveries per
environment. Ordinary probe failures — timed out, unreachable, over the cap — degrade to the cheap
pass; an owner refusal remains unavailable. Discovery never fails the request: an environment that
cannot be reached at all is answered
with one unavailable descriptor per target, because a selector that cannot render is worse than
one showing a greyed row with a reason.

Entry points:

- `apps/shared/src/external-agents/schemas.ts` — the contracts
- `apps/api/src/modules/external-agents/application/external-agent-discovery.ts` — the two tiers
- `apps/api/src/services/runtime-client/runtime-client.ts` — the typed hub facade and event filter
- `crates/mangostudio-runtime-cold/src/external_agents/` — the runtime host over the External Agents
  SDK: session supervisor, authorized launch, isolation and the mapper to the wire (see
  [The Rust runtime host](#the-rust-runtime-host))
- `apps/api/src/modules/external-agents/domain/adapter-descriptors.ts` — product declarations
- `apps/api/src/modules/external-agents/http/external-agent-routes.ts` — `GET /api/external-agents`

The selector does not poll. Environment state changes already publish a user-scoped invalidation
on the environments realtime topic, and that is exactly when these answers go stale.

## Capabilities

Capability flags are how an adapter refuses to fake parity. Nothing is true by default, and the
hub never declares one on an adapter's behalf — a hub-side table would disagree with a runtime of
a different version, and the runtime is the one that would actually run the turn.

| Flag                   | What it gates                                              |
| ---------------------- | ---------------------------------------------------------- |
| `structuredStreaming`  | Hosting the vendor at all; a text transcript is not enough |
| `reasoningStream`      | The reasoning panel                                        |
| `interactiveApprovals` | Approval prompts in the UI rather than a dead-ended TTY    |
| `resume`               | Continuing an existing vendor session                      |
| `modelCatalog`         | The model selector in the input bar                        |
| `images`               | Image attachments in the composer                          |
| `usageReporting`       | Per-turn token usage                                       |
| `cancellation`         | The stop button                                            |
| `steering`             | Sending a correction mid-turn rather than after it         |
| `sessionListing`       | Adopting a session started in a terminal                   |
| `nativeReview`         | The vendor's own review of uncommitted changes             |
| `accountUsage`         | Plan-level usage and rate limits                           |

Most are constants per adapter, decided by what the vendor's protocol offers. `modelCatalog` is the
exception and is decided **per install**: Claude publishes its model aliases in `--model`'s own
description, so a build that states them has a catalog and one that does not keeps the picker
hidden exactly as before. It is derived once and reported identically by `discover` and
`openSession` — a session that disagreed with the descriptor it was chosen from would offer a
picker the hub never validated a model against.

## Slash commands

Every vendor expands `/name` at the head of a prompt, in the exact non-interactive mode its adapter
uses — verified against live binaries, not inferred from the fact that a terminal does it. Nothing
in the prompt path escapes, wraps or rewrites a leading slash, and nothing needs to: the text
arrives as the user typed it and the CLI resolves the name against directories it read itself.

Three of them also _announce_ what they will expand, and the adapter forwards that as
`commands_available`:

| Target      | Where the catalog comes from                          | When                         | Descriptions |
| ----------- | ----------------------------------------------------- | ---------------------------- | ------------ |
| Cursor      | ACP `available_commands_update`                       | Once, when the session opens | Yes          |
| Antigravity | ACP `available_commands_update`, user skills included | Once, when the session opens | Yes          |
| Claude      | `system/init`'s `slash_commands`                      | At the head of every run     | No           |
| Codex       | Nothing on the wire; custom prompts are client-side   | —                            | —            |

The catalog is **a hint, not an allowlist**. A command file written after a Cursor session opened
still expands when typed and never appears in that session's list, so nothing refuses a name it has
not seen — the list exists to help a user find a command, not to gate one. Claude Code is exempt
from that staleness by construction: it is spawned again for every turn and re-reads its command
directories each time, which is also why the same event arrives once per run rather than once per
session.

Only two kinds of announced name are withheld, both on the vendor's own say-so: the ones Claude
Code marks `terminal_slash_commands`, which need the interactive terminal the adapter does not
give it, and its `__`-prefixed internals. Whether `/compact` behaves the same under `--print` as it
does in the REPL is the vendor's answer to give, so a hand-maintained list of "commands we think
are interactive" is not kept.

That makes `terminal_slash_commands` load-bearing, and it is **newer than the oldest Claude build
the adapter supports** (`2.1.211`). A run that does not state the list — because it answered with a
scalar, or because it predates the field, as the recorded `2.1.226` fixture does while still
announcing `doctor` and `color` — gets **no catalog at all** rather than one that quietly publishes
names needing a terminal. The composer falls back to the library scan there, the same way it does
before a target's first turn.

Codex has no catalog to send, and the composer falls back to the library's scan of
`~/.codex/prompts` for it — which is the same fallback every target uses before its first turn.
Giving MangoStudio's own runner real commands is [#961](https://github.com/juliopolycarpo/mangostudio/issues/961);
until then `/name` reaches a native chat as a request for the skill of that name, advertised in the
`<available-skills>` section rather than expanded by a loader.

## Permissions

Two orthogonal product axes:

- **Level** — `read-only`, `default`, `full-access`: what the agent may do.
- **Approval routing** — `user`, `auto-review`: who answers its prompts.

They are separate because in at least one vendor they genuinely are. Codex sets what the agent may
do with a sandbox plus an approval policy, while a separate field decides who reviews the prompts,
and that reviewer applies at _any_ sandbox level. A flat list of four choices could not express
"read-only **and** auto-reviewed".

### Presets

Two axes is an honest model of what the vendors offer and also two questions a non-expert did not
ask. Crossed, they are six cells — three of which no vendor offers and one of which is dangerous —
while the user's actual question is how much the agent should bother them. Three named presets
answer that, and the matrix moves behind an "Advanced" disclosure in the same panel rather than
away: it is what anyone who wants the axes reaches for, and what a stored custom pair is edited
with.

| Preset       | Candidates, in order                               |
| ------------ | -------------------------------------------------- |
| `careful`    | `read-only × user`                                 |
| `balanced`   | `default × user`                                   |
| `autonomous` | `full-access × user`, then `default × auto-review` |

A preset is a list of pairs, not one pair, because the same preset is not the same pair everywhere:
Claude's `auto-review` is an account-gated classifier and Codex's is a sandbox. The first candidate
the descriptor reports `supported` wins, and `autonomous` leads with `full-access × user` precisely
because both its candidates are unattended and only the first is expressible on every vendor.

A preset with no supported candidate is **not offered** rather than offered and refused: a control
that cannot work reads as a MangoStudio fault instead of as something this vendor does not do. The
matrix opens expanded when the stored pair matches no preset, so a user who already chose a custom
combination is not told it vanished.

The unattended warning follows the axis the preset _resolved_ to, not the preset. `autonomous`
falling back to `default × auto-review` cannot leave the workspace, so the level warning would be
false there — the true statement is that its approvals are answered without the user.

### Who answers a Claude prompt

Nobody, and Claude is now told so. `--permission-prompts none` is on every turn's argv for a build
that declares the flag (2.1.259+), because `interactiveApprovals` is false for this target and a
prompt has nowhere to go — see **Deliberately out of scope** for why the control channel is not
reachable.

This is pinning rather than a fix. On 2.1.260, with the flag's default of `host` and stdin closed
after the prompt, an unmatched `Write` under `--permission-mode default` already produces
`system/permission_denied`, a `tool_result` marked in error, exit 0 and no file. Nothing hangs.
What the flag buys is that the property survives another default change: a future build honouring
`host` by _waiting_ would park every approval-needing turn until the idle timeout.

Roughly, per vendor:

```text
LEVEL         codex                          cursor (ACP)        antigravity (ACP)      claude
read-only     sandbox read-only              plan mode           no mode mapped         plan
default       workspace-write + on-request   agent mode          no mode mapped         the account's own default
full-access   full access + never ask        unsupported         unsupported            bypass permissions

ROUTING       codex                          cursor (ACP)        antigravity (ACP)   claude
user          reviewer = user                permission request  permission request  default / manual
auto-review   reviewer = auto review         unsupported         unsupported         auto, where the account allows it
```

But the axes are **not freely composable everywhere**: Cursor and the Antigravity CLI expose a
fixed set of session modes, and Claude collapses both axes onto one flag whose values depend on plan tier, model and
organization policy. So the axes stay as the product vocabulary, and **each adapter returns the
combinations it actually supports**, each marked `supported`, `unattended`, and — where refused —
with a reason. The UI renders that list and nothing else; it never composes two independent
controls into a pair no adapter offered. That is what stops an impossible state from being
offered for a vendor whose two axes are really one.

Cursor is where "the adapter decides" stops being theoretical. Over ACP it has one control where
Codex has three — a session mode, changeable on a live session — and no reviewer field at all. The
runtime maps the levels itself (`session_modes` in the adapter's `map.rs`), because the SDK's
built-in Cursor profile names no modes, and sends `session/set_mode` when a session opens and before
every prompt: the hub keeps a session when the person changes the permission. A read-only turn on a
build that does not list the mode, or refuses it, gets no prompt, since it would otherwise run with
more access than was chosen. The default level needs its mode only to leave plan mode, so a build
that lists no modes still opens and runs at that level. Its
print mode has `--force` and `--auto-review`, and its own `cli-config.json` carries an approval
mode, but neither is reachable through the protocol. The only way to fake either would be to
auto-answer every permission request, which would make MangoStudio the thing granting the
permission. So both come back `supported: false` with a reason that says where the setting actually
lives, and **no code path answers a permission request on the user's behalf**.

The Antigravity CLI is held to the same rule and maps less. Its `session/new` lists mode ids
(`default`, `accept-edits`, `auto`, `plan`), but Google's ACP guide documents none of them and none
means "acts without asking", so the adapter maps no mode and sets none. Read-only and default come
back supported with the user answering every request; full access and every auto-review cell come
back `supported: false` with a reason key naming where the setting lives. The runtime never adds
`--dangerously-skip-permissions` or any other flag: the argv is `agy acp`, the one launch Google's
terms name as a permitted interface.

Because the API union is closed while the columns that persist a choice are `TEXT`, the read path
normalizes an unrecognized stored value to the **restrictive** end — `read-only` and `user` — and
records that it did. A downgrade must never widen privilege.

## Workspace trust

Choosing a folder for a chat says where files live. For some vendors it also decides something
else: opening a Cursor ACP session against a directory makes the CLI load that directory's rules,
project configuration and MCP server definitions — instructions written by whoever wrote the
repository — and follow them. ACP offers no flag to decline it. The Antigravity CLI is gated the
same way for its own reasons: the session runs the folder's hooks and loads its plugins. Both
vendors are listed in `EXTERNAL_WORKSPACE_TRUST_TARGETS`, and a grant for one never covers the
other.

That is a decision about **executing third-party configuration**, so it is asked separately from
the vendor disclosure and recorded per `(user, environment, canonical workspace)`. The first turn
in an untrusted workspace is refused before the stream opens, with the canonical path the target
machine spells, and the client turns that refusal into one dialog and one retry. The grant covers
exactly that directory: a parent's grant does not cover a child.

A grant can be withdrawn: `GET /api/external-agents/workspace-trust` lists the signed-in user's
current grants and `DELETE` on the same path removes one, named by the stored
`(targetId, environmentId, workspacePath)`. The path is matched literally and never canonicalized
again, so a grant stays revocable while its machine is offline. A key the user never granted
answers 404, whoever else granted it. Settings > External agents lists the grants and wires the
button. Both the grant and the revoke write a `workspace_trust_*` diagnostic log entry.

Withdrawing does not reap sessions, unlike withdrawing a vendor disclosure. The gate runs on every
send, so the next turn in that folder is refused and asks again; a turn already running keeps
going, because the vendor loaded the folder's configuration when the session opened and stopping
the turn would not unload it.

Only vendors that have declared what they load are gated. Extending that list is how another
adapter opts in — a disclosure that cannot name what it covers is a dialog people learn to dismiss.

## Vendor text is bounded

Everything a vendor emits is text MangoStudio did not write, rendered in MangoStudio's UI and
stored in MangoStudio's database. It passes through untranslated. Before an event is persisted or
rendered, at the runtime boundary:

- C0 and C1 control characters are stripped, keeping only tab and newline.
- Bidirectional overrides and isolates are stripped — they let a label render in an order its code
  points do not have, which is how a benign-looking command hides what it will run.
- Each field is cut to an explicit **code-point** limit (128 for a tool name, 256 for a title,
  4096 for a detail, 2048 for an error message), never a UTF-16 cut that could split a surrogate
  pair, and the event is marked as truncated. A whole turn's persisted payload is bounded too: one
  in-bounds event says nothing about ten thousand of them.

The limits live in `apps/shared/src/external-agents/vendor-text.ts`.

A running turn is checkpointed as one full write of its message row and then deltas in
`message_checkpoint_deltas`, so the row alone is stale until the turn ends. A reader of a generating
message folds the deltas through `foldCheckpointDeltasIntoRows`, and so does boot recovery
(`reconcileExternalTurns`) before it settles a turn, because settling the row deletes them.

The transcript keeps vendor prose in ordinary `text` and `thinking` parts, so a partial turn is
still readable everywhere a message is. What marks it as vendor-authored is the message itself:
an assistant message whose parts contain an `external_turn` record was produced by a vendor and
by nothing else. There is no mixed message to disambiguate — a chat runs one kind of turn, and a
MangoStudio turn never writes an `external_turn` part.

Vendor prose renders **as markdown, through the same renderer as a MangoStudio turn's**. A vendor
writes markdown because it assumes a terminal renders it, so rendering it literally showed `##`
and `**` raw rather than hiding anything. The safety property is not the caller's choice of
renderer, it is what the renderer emits: `MarkdownContentRenderer` escapes raw HTML instead of
parsing it, resolves every link and image target through a scheme allowlist
(`http`/`https`/`mailto`, everything else becomes `#`), escapes link _label_ text so markup cannot
be smuggled past a safe href, and downgrades an image to an anchor so no vendor-named URL is ever
fetched. A renderer that leaked any of those would leak them for MangoStudio's own model output
too — which is equally model-written — so the boundary belongs there and not at a per-caller flag.

## Credentials

MangoStudio never reads, stores, logs or transmits a credential value.

It **may** read a bounded, non-secret CLI config to test whether a key is present — Cursor
publishes sign-in state that way, and `probe_config_key` in
`crates/mangostudio-runtime-cold/src/probing/detection/auth_signal.rs` does exactly that: a length-capped read, a
parse, one boolean out. The parsed value is never retained and no part of it reaches a result, a
log or a diagnostic. Credential _files_, by contrast, are stat-only: `probe_auth_file` never opens
one.

The Antigravity CLI gets neither: its sign-in sits in the OS keyring, so no file is read or
statted for it (`AgentAuthDefinition::NotProbed`), and the SDK profile forwards no environment
variable, so `GEMINI_API_KEY`, `GOOGLE_CLOUD_PROJECT`, `GOOGLE_CLOUD_LOCATION` and `AGY_ADC_AUTH`
never reach the process. `adapter/environment_tests.rs` pins that.

The config read is a fallback. Claude, Codex and Cursor answer authoritatively through their own status command,
and that path reads nothing.

Where a status call returns account identity, it is treated as personal data: only a minimal
display label crosses the wire, only to the user who owns the environment, never persisted into
chat history, and redacted in diagnostics and logs. Claude's status call returns an email, an
organization id and an organization name; none of them leave the runtime.

External agents are **unavailable by default** in any environment whose transport has not attested
an isolated OS identity and vendor credential home. Logical ownership of a `(userId,
environmentId)` pair is not an operating-system identity, and two users sharing one machine
account would share one vendor sign-in.

## Isolation

The whole model rests on the vendor owning authentication. That is only true if the vendor's
credentials belong to the person whose turn is running, so an environment has to **prove** it —
absence is default-deny, and there is no configuration flag that fabricates a proof.

The proof has two halves, in two places, because neither side can supply the other's.

The **runtime** attests what it can establish about itself, in
`crates/mangostudio-runtime-cold/src/external_agents/isolation.rs`:

| Method             | What it means                                                          | Who makes it                                      |
| ------------------ | ---------------------------------------------------------------------- | ------------------------------------------------- |
| `single-user-host` | The hub process serves exactly one MangoStudio user on this OS account | A paired machine for its owner                    |
| `os-account`       | This process has its own uid and its own credential home               | Local, ssh, wsl, and a hub-launched stdio runtime |
| `container`        | A container whose credential home is genuinely its own                 | Container environments                            |

`container` is a _check_, not a label. Containerization alone proves nothing: a
`-v ~/.claude:/root/.claude` bind mount puts the host's vendor logins inside a container whose uid
namespace and filesystem both still say "isolated". So the mount table is read and any mount at the
credential home — or at `~/.claude`, `~/.codex`, `~/.cursor`, `~/.gemini` and the XDG equivalents — withdraws
the attestation. Symlinks count too: those directories, `~/.claude.json` and the sign-in files inside
a vendor directory (such as `.credentials.json` or `auth.json`) are checked where they lead as well as
where they are, so `ln -s /data/claude ~/.claude` on a mounted `/data` withdraws the attestation, and
so does a link that cannot be followed. Links to anything else in a vendor directory, for example a
shared `skills` folder, do not. A container whose mount table cannot be read attests nothing.

A runtime newer than the hub may attest a method this table does not list. `runtime.health` reads
the method as a bounded, URL-safe string, so the report is still accepted and the rest of the
manifest still refreshes. The hub reads an unknown method as **unproven isolation**: it drops the
attestation, so the manifest carries no `identityIsolation` (even when `hello` announced a known
method — the newest answer wins) and everything gated on it fails closed with
`EXTERNAL_ISOLATION_UNPROVEN`. It logs `unknown_identity_isolation_method_skipped` once per
environment. The enum stays closed wherever the hub produces the value: the manifest and the
`isolation` it sends back never carry a method this build cannot name.

The attestation carries a `credentialHomeFingerprint`: a non-reversible digest of the credential
home's identity, never its contents and never a path that would leak a username. It exists so the
hub can notice that the identity behind a session changed. The wire value is an opaque string
(`hmac-sha256:<64 hex>`).

The digest is an HMAC-SHA256 under a **host secret**: 32 random bytes the runtime generates on first
use and stores at `<credential home>/.mango/host-secret`, owner-only (`0600`; a DACL rewrite on
Windows). The identity it keys (platform, uid, resolved home path, device and inode) is guessable,
so without the secret an observer holding a descriptor could confirm candidate values offline.
The Codex `account.fingerprint` key and the published fingerprint come from the same secret under
different domain prefixes, so the published value is never key material. The secret is never logged
or sent.

- **One secret per credential home**, not per runtime slot or `MANGO_HOME`. The registry above
  detects one home claimed by two users by comparing fingerprints, so every runtime reading the same
  home must derive the same value. Another host has its own secret and reports a different
  fingerprint for the same path.
- **Creation is atomic**: a lock plus a temp-write-and-rename, so concurrent first starts end with
  one secret. The temp file is created empty and restricted to the owner before any byte is written
  (on Windows the DACL rewrite lands first; on Unix the mode is set at open).
- **A missing, truncated or oversized file is replaced**, and so is one other accounts could
  read: on Unix any group or other mode bit, on Windows a DACL that is not the protected,
  owner-only one the runtime writes (an inherited or extra entry counts), since that secret is
  already exposed. Replacing a file logs a warning with the path and the reason, never the value.
- **A read error is not a verdict.** If the file exists but cannot be read for a reason other than
  absence (`EMFILE`, `EIO`, a Windows sharing violation), the secret is left alone and that call
  gets no attestation; the next call reads the same secret. Only a definite answer about the file
  rotates it.
- **Replacing the secret changes every fingerprint.** The hub sees new credential homes, and a
  continuation bound to the old Codex account fingerprint starts a fresh vendor session instead of
  resuming. Deleting `host-secret` is the supported rotation. A container whose home is not on a
  persistent volume rotates on every start.
- **An unwritable home yields no secret**, so no attestation and no account fingerprint; the hub
  reads that as `isolation-unproven`. There is no unkeyed fallback.

Every attestation is derived by the process making it, from its own credential home — including
Local's. Local used to run inside the hub and report `single-user-host`; it is now a spawned Rust
runtime that reports `os-account` for the same home. What made Local's claim single-user is still
the hub's: `createLocalRuntimeConnector` binds the OS credential home to one MangoStudio user,
announces `externalAgentIsolation: "withdrawn"` once a second owner appears (closing every
attested Local connection first), and never attests the `local` stand-in. The runtime reads that
claim from the hub's `hello` and omits its attestation from `runtime.health`, and the hub strips it
from the manifest.

The **hub** supplies the half a runtime cannot. From inside, a dedicated per-user SSH account and a
shared service account four people's keys land in are indistinguishable — same uid, same `$HOME`,
same everything. The hub is the only party that sees both the OS identity and which MangoStudio
user each connection belongs to, so
`apps/api/src/modules/external-agents/application/external-identity-isolation.ts` watches for one
fingerprint claimed by two users and withdraws the attestation from **both**.

That half travels on the wire. The hub announces `externalAgentIsolation: 'single-user' |
'withdrawn'` in its `hello.capabilities` — beside `hub`, not inside it, because the hub identity
object refuses unknown members and an older runtime would discard the whole thing — and the runtime
stops attesting when it hears a withdrawal. It is announced rather than passed at spawn because
most runtimes are not spawned by the hub at all, and because a claim frozen into an argv could not
be revoked without restarting a machine the hub does not own.

The two hellos cross: a session sends its own from its constructor, so the manifest the runtime
announced was composed before it could read the hub's refusal. The withdrawal is therefore applied
on both sides — the hub withholds `identityIsolation` from the manifest it accepts, since it
already knows what it refused, and the runtime honours the refusal from its next answer onward,
which is what `runtime.health` and a refreshed manifest report. The hub retains its claim on the
connection and applies the same withdrawal rule to every manifest replacement, so an older peer
that repeats its attestation in health cannot restore it. Discovery and environment status both
read the accepted manifest.

Withdrawing from everyone, rather than keeping it for whoever arrived first, is deliberate. The
danger is not that the newcomer reaches the incumbent's `~/.claude`; it is that one vendor login
sits in that shared home and nobody can say whose it is, so the incumbent is as likely to be
spending the newcomer's subscription seat as their own. Once contested, a fingerprint stays
contested for the life of the process: a user closing a laptop does not un-share a credential home.
Sessions already running on a newly contested home are closed, because refusing only the next turn
would leave the thing just decided to be unaccountable still running.

**Discovery is cached; authorization is not.** Both paths consult the registry. A turn is refused
with `EXTERNAL_ISOLATION_UNPROVEN` even when a stale descriptor said otherwise, and the
`credentialHomeFingerprint` is part of a continuation's binding, so a resumed vendor session that
silently moved to a different OS identity starts fresh instead, and the turn reports
`conversationReset: nonresumable`.

**A failed account check is not another account.** The Codex account fingerprint is part of that
binding too, and a probe whose `account/read` or app-server failed reports `authState: unknown` with
no account. The hub records that as `unverified`, which matches every account, so the stored
conversation is resumed and keeps the last fingerprint that was verified. Codex on a provider of its
own reports the same and is not blocked. Claude, Cursor and Antigravity report no fingerprint, so an
account change there is never detected. When a known account, the machine, the workspace or the
credential home really changed, the stored row is replaced by the new conversation only after that
has opened: a failed open loses nothing.

### What an operator does about it

The remedy is never in MangoStudio's settings — it is a change to the machine:

| Environment | What makes it eligible                                                    |
| ----------- | ------------------------------------------------------------------------- |
| Local       | Run the hub for a single MangoStudio user                                 |
| WSL         | A distinct WSL user account per MangoStudio user                          |
| SSH         | A per-user account on the remote host, not one shared login               |
| Container   | A container per user, with no mount exposing the host's agent credentials |
| Paired      | Pairing does not transfer credentials; a paired machine serves its owner  |

An operator override is deliberately **not** provided. If one is ever added it belongs in managed
configuration with an audit record, not a runtime environment variable — the point is that the
attestation cannot be asserted by the party that benefits from asserting it.

## Third-party ownership

Every external agent is another company's software, running under its own terms, billed to its own
account. The disclosure that says so is a **precondition the hub enforces**, not a modal the
browser decides to show: a gate only one client honors is a courtesy, and the external API sends
the same conversation to the same company.

| Target        | Company   | Owns auth | Owns billing | Owns tools & permissions |
| ------------- | --------- | --------- | ------------ | ------------------------ |
| `codex`       | OpenAI    | Yes       | Yes          | Yes                      |
| `cursor`      | Anysphere | Yes       | Yes          | Yes                      |
| `claude`      | Anthropic | Yes       | Yes          | Yes                      |
| `antigravity` | Google    | Yes       | Yes          | Yes                      |

Vendor names, terms URLs and privacy-policy URLs are **data**, in
`apps/shared/src/external-agents/vendors.ts` — not translated strings, because a localized URL is a
different URL and a paraphrased term of service is MangoStudio making a claim about obligations
that are not its to state. Branding is nominative use only: the name identifies the tool being
launched, with no logos, no wordmarks and nothing implying an endorsed or partner integration.

An acknowledgement is recorded per `(user, vendor)` and goes stale on any of three things: the
disclosure text version, the vendor's declared capability set, and **the resolved effective
permission default**. The third is why the record carries a context fingerprint rather than a
boolean. Claude Code's default permission mode moves from `manual` to `auto` for Pro, Max and Team
accounts on 2026-08-14; nothing about MangoStudio changes and no capability flag changes, but what
runs without asking goes from "reads only" to "everything, with a classifier reviewing each
action". Consent given for the first must not silently cover the second.

Two of those three materials come from the **adapter that would run the turn**, so the fingerprint
is only ever compared against an adapter's answer. The cheap discovery pass reports every capability
false and no effective default — it looked for a binary, it never asked what the binary would do —
and treating that placeholder as a finding made an ordinary cold cache indistinguishable from a
vendor that had changed. A reload, a sign-in or a runtime reconnect drops the discovery cache, so
the notice came back on every one of them for consent nobody had withdrawn. Unknown is therefore not
stale: with no adapter answer the row is still checked for existence and for the current text
version, and nothing else. For the same reason the acknowledgement endpoint is the one discovery
caller that **waits** for the authoritative pass — a selector render may serve a placeholder for a
few seconds, a consent record may never store one.

Revoking blocks new starts and closes live sessions, so withdrawing never leaves a vendor process
running that the owner has just refused. No configuration flag or environment variable satisfies
the gate.

### The `~/.claude` inheritance limit

Claude Code is hosted **without** `--bare`, which means a MangoStudio turn loads the same context an
interactive session would: hooks, skills, plugins, MCP servers, auto memory and `CLAUDE.md` from the
working directory and from the runtime host's own `~/.claude`. A hook or MCP server configured on
that machine, outside MangoStudio, executes inside a MangoStudio turn.

This is not an oversight, and it is not fixable **for this adapter**. `--bare` skips all of it, but
bare mode never reads OAuth credentials or the system keychain: it authenticates from
`ANTHROPIC_API_KEY`, from an `apiKeyHelper` supplied through `--settings`, or from a third-party
provider's own credentials (Bedrock, Vertex, Foundry). None of those is the subscription sign-in this
adapter hosts, so for a subscription-backed account determinism and authentication are mutually
exclusive, and v1 takes authentication. The disclosure states the inheritance rather than papering
over it.

Two consequences for the drift work in plan 010: the vendor documents that `--bare` "will become the
default for `-p` in a future release", which would break subscription-backed turns without warning,
and `system/init.plugins`, `plugin_errors`, `mcp_servers` and `mcp_server_errors` are the fields
that reveal what actually loaded.

## Hosting a turn

An external turn takes the same SSE transport as an internal one — same framing, same keepalive,
same `done` terminator — because the client renders one chat. Only the producer differs. The
streaming route branches on the chat's runner **before** the model, agent and provider preflight:
an external turn resolves no MangoStudio model, and running that preflight first would answer a
chat that needs no model with `NoModelAvailableError`.

The wire vocabulary is a parallel set of `external_*` chunks rather than a reuse of `text`,
`tool_call_started` or `mcp_elicitation_request`. Those carry MangoStudio's own assumptions — a
tool the executor can re-run, an elicitation its MCP client owns — and a vendor's output entering
any of them is the failure this whole context exists to prevent.

The projection from a neutral event to a chunk lives in `apps/shared/src/streaming/external-events.ts`.
The hub builds the durable transcript from the _same_ events, through a second projection —
`ExternalTurnTranscript` — so there are two of them, not one: the live render and the reloaded one
each have their own path from the same source. `apps/frontend/tests/unit/features/generation/external-turn-live-vs-reload.test.ts`
drives both from one event sequence and compares the results, which is what keeps them from
disagreeing.

`external_turn_completed` carries the terminal reason. The vendor's own `completed` and `error` are
two of nine ways a turn ends and the hub decides the other seven, so without it a live view could
only ever show two outcomes and a reload would replace them with a third.

`external_turn_waiting` is hub-originated too. The submission loop retries a turn the runtime never
received with capped backoff and no deadline, so a turn that is not reaching the agent would look
exactly like one that is running. Once the waits add up to more than one backoff cap (30 s by
default) the loop reports why, `runtime-unreachable` (the hub could not write the request, or the
connection is gone) or `runtime-busy` (the runtime keeps declining it), and reports again with no
cause when the connection returns, the runtime accepts, or the turn ends. The cause is also stored
as `waiting` on the `external_turn` part, so a reload mid-wait shows it, and `finalize` drops it. The
turn footer renders it as a notice; the live-vs-reload test covers the pair.

An event type this hub does not recognize is dropped as inert, because a runtime newer than the hub
may send progress the hub cannot read. The hub cannot tell that from an unreadable ending, and
silence does not tell it either: a vendor running a long tool sends nothing, and no heartbeat exists.
So each unrecognized event starts a quiet window (30 seconds) that any recognized event clears. When
it lapses the hub asks the runtime, through `runtime.health`, whether the session still has a turn
running:

- `idle` ends the turn as `vendor-error` with the error code `unrecognized_event`, identically live
  and on reload. Nothing is cancelled, since the runtime reports nothing running.
- `running`, `closing`, a session missing from the report (its rows are capped) and a failed or slow
  read (5 seconds) all leave the turn running and ask again later, with a doubling wait up to five
  minutes, because a health read runs the runtime's `git` and `gh` probes.
- A pending approval suspends the check; the runtime's own approval timeout ends that wait.
- 65 minutes after the last unrecognized event the hub ends the turn whatever the runtime says and
  asks the vendor to cancel. The runtime's hard turn timeout is one hour, so by then it has ended
  the turn itself.

The wait is the fallback for a runtime that does not say. A runtime marks every event it treats as an
ending with `terminal: true` on the envelope (`completed`, `cancelled`, `error`, and any ending kind
added later), and the hub ends the turn on an unrecognized event that carries it, at once and without
reading `runtime.health`. The outcome is unknown, so the turn ends as `vendor-error` with the error
code `unrecognized_terminal_event`, the kind is logged, and the vendor's payload is dropped as before.
Nothing is cancelled, because the runtime has said the turn is over. A recognized kind keeps its own
handling whatever the marker says, and an unrecognized event without the marker still takes the quiet
window above.

The envelope is closed, so a hub built before the key would drop any event that carries it. The
runtime therefore sets `terminal` only for a hub that announced `externalAgentTerminalMarker: true`
in its hello (`HUB_TERMINAL_MARKER_CAPABILITY`); an older hub never does, and keeps receiving
envelopes it can read, with the quiet window as its only ending signal.

## Steering

Codex only. `turn/steer` is a first-class client operation in Codex's own protocol — the user
sends more input into a turn that is still running, and the vendor redirects rather than queuing
it behind the current work. Cursor, the Antigravity CLI and Claude have no equivalent: a second message to any of them is a
new turn, or dies with no owner to answer it. Composing "steering" on top of that would give the
same button two different meanings depending on which vendor happened to be selected, so the
capability flag comes from whether the adapter implements the optional `steer` member, and the
composer reads it from there rather than assuming.

The composer gates the affordance on the adapter's static capability alone. Codex's own protocol
gives no advance signal that a specific in-flight turn will refuse a steer; `Turn` carries no such
field. So a refusal is discovered by attempting it, not predicted before the button is shown, and
`turn-not-steerable` is what a rejected attempt reports back. The one exception is a turn
MangoStudio itself started as a review: nobody has to ask Codex about a turn the hub knows the kind
of, so both the hub and the adapter answer `turn-not-steerable` locally, before the durable record
a steer would otherwise leave behind.

**Persistence order is the whole feature.** The hub writes the steered text into the running
turn's transcript — optimistically, as accepted — _before_ calling the runtime, not after. A vendor
call that succeeds but whose acknowledgement is lost must never make the user's own words
disappear from what they see on reload; writing first and correcting the record in place on an
actual rejection is what keeps that true. The five rejection reasons —
`turn-already-completed | not-supported | session-lost | turn-not-steerable | id-reused` — are
answered from cheapest to most expensive: a missing live turn, a session's own capabilities, a
stale `nativeTurnId`, and a `clientMessageId` reused with different text are all decided by the hub
without a runtime round trip; only Codex's own turn state needs one.

A refusal can come before or after that write, and its reason does not say which. The route's 409
therefore carries `recorded`: the composer clears the text when it is in the transcript, and keeps it
when the composer holds the only copy.

A request the hub's own session or the runtime proves never reached the vendor
(`classifySubmissionFailure` says `not-submitted`) is answered as an ordinary `turn-not-steerable`
rejection, so the caller may resend under a new id. Any other failure — the hub's deadline passing,
the connection closing under the call, or an error the runtime answered — leaves delivery unknown,
and that is its own outcome rather than a rejection or a rethrown error:

- The part is corrected in place to `status: 'delivery-unknown'` (no `reasonCode`), the live stream
  sends the same `external_steer` chunk with that status, and the route answers `200` with
  `{ accepted: false, deliveryUnknown: true }`. The 200 declares `ExternalSteerSuccessResponseSchema`
  (accepted or delivery-unknown) and the 409 declares `ExternalSteerRefusedResponseSchema`, so Eden's
  `data` never types as a refusal. The runtime contract is untouched: the runtime never says "unknown", so `ExternalAgentSteerResultSchema` and the
  rejection reasons stay refusals only. Parts stored before the status existed read unchanged.
- It is not `rejected` because the agent may have taken the steer. A durable rejection cannot later
  be corrected to accepted, and it invites a resend under a fresh id after a reload, which can
  deliver the steer twice.
- The id keeps that answer for the life of the turn and is never dispatched again. The runtime
  drops its steer receipt when the vendor call fails (`turns.rs`), so a same-id redispatch would
  reach the vendor a second time; the hub's cached attempt is what makes a retry safe.
- The composer never resends it. The part shows a warning (not the danger tone of a refusal) telling
  the user to check the agent's reply before sending again, and the composer's next steer is the
  user's own action under a fresh id.
- The state is final. The hub's `clientMessageId` never reaches the vendor, and the user-message
  items Codex emits are dropped by the adapter (the SDK renders nothing for `userMessage`), so no
  later signal can be matched to the steer to upgrade it to `accepted`. A steer whose runtime call has not answered when the turn's
  final write passes keeps the status it had then.

That same durable write is charged against the turn's byte and event budget, exactly like a vendor
event — a steer is up to 1 MiB and the caller may attempt as many as it likes, so without a charge
it would be a second, uncapped way to grow the message `EXTERNAL_TURN_PAYLOAD_MAX_BYTES` exists to
bound. The attempt that crosses the line is kept, matching how the same budget treats a vendor
event, but the turn ends there: no further steer, and no further vendor event, follows it.

Live delivery holds an `onEvent` notification back if it arrives while an already-durable steer's
outcome has not been reported yet, and releases it right after that report — a live listener would
otherwise see the vendor event before the steer that, in the durable transcript, came first. A
steer's own runtime acknowledgement is not part of what a turn's terminal path waits on
indefinitely, either: `terminate` gives it a few seconds to land and correct the record in place,
but an unresponsive one no longer keeps Stop, or the vendor's own completion, waiting for it.

The Codex adapter refuses locally, before any request, when an approval is currently outstanding on
the same turn. The shared JSON-RPC client answers one message at a time and does not read past an
unanswered server→client request, so a `turn/steer` sent into that window could never see its own
response — the adapter reports `turn-not-steerable` instead of leaving the caller to hit the
request's own timeout.

## Adopting a session started outside MangoStudio

Codex, Cursor and the Antigravity CLI keep their own conversation history, and the people who use this feature are
by definition already terminal users. The common shape is: start something in a terminal, get deep
into it, then want the transcript, the approval UI and the persistence MangoStudio provides.
Adoption is what makes that possible without re-explaining everything.

**Adoption is a pointer, not an import.** MangoStudio does not copy the vendor's transcript into
its own message table. The chat opens with a marker part saying it continues a native session, and
turns from that point stream and persist normally. Two reasons: the vendor owns that history, and
duplicating it creates two divergent copies of one conversation; and the vendor's transcript is not
in MangoStudio's part format, so importing means a lossy translation nobody asked for.

**Codex, Cursor and the Antigravity CLI only.** Codex has structured, paginated `thread/list`;
Cursor advertises `sessionCapabilities.list` and answers `session/list` with cwd filtering, and the
Antigravity CLI's `initialize` advertises the same capability, so it takes the same path through
the SDK's ACP harness. The picker offers whatever the adapter's capabilities say it can list; no
target name is checked. The ACP harness lists only the workspace it is given, so the runtime refuses
an ACP listing that names none (`details.listing: "workspace-required"`), the hub answers
`EXTERNAL_SESSIONS_NEED_WORKSPACE`, and the picker asks for a folder. An older runtime still answers
that request with an empty list. Claude Code has no
usable listing — its history is internal JSONL under an encoded `~/.claude/projects/<cwd>/` path
that the vendor's own documentation calls internal and subject to change — so its picker entry says
that, rather than implying something is missing. "Continue the most recent session" is not offered
as a substitute: it is race-prone against a session the user is actively driving in another
terminal, and it can pick up the wrong workspace or the wrong vendor account. Omitting the vendor
beats guessing which conversation somebody meant.

The two listings differ more than a neutral schema suggests, and the differences are where the bugs
live:

- Codex's `Thread.id` is the thread; `Thread.sessionId` is a _different_ required field naming the
  whole thread tree. `thread/resume` takes the first. Its `name` is nullable and `preview` — "usually
  the first user message" — is required, so a null title falls back to the preview. Timestamps are
  Unix **seconds**. `turns` is documented as empty at list time and there is no `messageCount`
  field, so nothing derives a message count. Ephemeral threads and anything with a
  `parentThreadId` are excluded, and `sourceKinds` is always an explicit allowlist — five of the
  ten kinds are Codex's own subagent, review and compaction threads.
- Cursor's rows are `sessionId`, `cwd` and an **ISO-8601** `updatedAt`, with no title of any kind.
  Its rows render as workspace plus age, and nothing synthesizes a title to fill the gap.
- The Antigravity CLI's `session/list` rows were not read from a live session. Whatever title the
  vendor sends passes through the bounded-text rules above.

`updatedAtMs` is normalized once, at the runtime boundary, so no consumer sees a vendor's native
time format.

Three properties adoption needs beyond the listing itself:

- **Re-read at adoption.** A listing proves a session existed when the page rendered. Adoption
  re-reads the exact metadata — id, cwd, updated time — and refuses if it changed or vanished. A
  picker row is a hint, not a handle, and a session written to since the picker loaded is one
  somebody is using right now.
- **Adopt strictly.** The ordinary turn path resumes with `resumeMode: 'fallback'` (Claude, whose harness
  refuses a fallback resume, resumes strictly), which is right for a send and wrong for adoption: a user who chose a specific conversation must not silently get
  an empty one. The continuation row carries `pendingAdoption` until the vendor confirms the
  resume, and that flag is what makes the first open strict.
- **Take a lease.** Two MangoStudio chats must not attach to one native session concurrently. The
  lease is keyed by `(environmentId, targetId, nativeSessionId)` with an owner and an expiry,
  refreshed while the chat keeps opening sessions and released when its continuation is dropped. It
  cannot see the user's own terminal — nothing on the hub can — but it makes the half MangoStudio
  owns single-writer, and gives adoption somewhere to refuse rather than a race to lose.
  A lease lapses under a session that stays open, and a conversation MangoStudio started never had
  one, so adoption also asks the session manager and refuses a session any chat has open or is
  opening. The reverse is checked when a chat resumes its stored conversation: if another chat
  holds the lease or has it open, the resume starts a new conversation and reports
  `conversationReset: nonresumable`. An adoption the vendor has not confirmed fails instead,
  because adoption is strict.

Listing is guarded exactly like a turn, with one addition: without an isolation attestation it is
not offered at all. Showing another OS user's conversation titles is a worse disclosure than
sharing a credential.

## Reviewing the working tree

Codex only. `review/start` is a first-class non-interactive review in Codex's own protocol, with
`enteredReviewMode` / `exitedReviewMode` items bracketing it — a product feature, not a prompt
template, and the `nativeReview` capability comes from whether the adapter implements the optional
`startReview` member.

**It is not auto-review.** The permissions dropdown's `auto-review` routing decides whether a
subagent answers the _agent's own tool calls_; this reviews the _user's code_. Same word, opposite
subjects, so each surface's copy states its subject explicitly and the two never appear adjacent:
the action lives in the repository panel, next to the changes it reviews.

One target ships, `{ type: 'uncommittedChanges' }`, modelled as a discriminated union with a single
member so Codex's `baseBranch`, `commit` and `custom` are additive later rather than a breaking
reshape of a string enum. Delivery is always `inline`, and `ReviewStartResponse.reviewThreadId` is
**asserted** to be the session's own thread rather than assumed: detached delivery runs the review
on a thread nothing is subscribed to, so a build that returns another id fails the call instead of
streaming into the void.

A review is a turn that happens to be a review. It uses the same session, the same active-turn
rule, the same `clientMessageId` idempotency, the same event topic and sequence, the same
persistence and the same cancellation — the bracketing items render as ordinary `kind: 'review'`
activity and the verdict as ordinary assistant text, so no second event vocabulary exists. Two
things differ: the vendor call is awaited, because only its response names the thread; and the turn
reports `turn-not-steerable` without a round trip, both in the adapter and in the hub, because
steering a review has no coherent meaning.

**Permissions stay with the thread.** Ordinary turns send the current sandbox, approval policy and
model on every `turn/start`. A review does not: Codex `review/start` has no equivalent fields, and
reopening the session to apply a newer pair would bypass the policy this conversation already
runs under. A permission change takes effect on the next send, not on a review of the working
tree that is already in this chat.

**The Git precondition is MangoStudio's own.** Codex does not refuse a review in a non-Git
directory — it completes, logging `fatal: not a git repository` internally, having reviewed
nothing — so the hub enforces it, and `EXTERNAL_REVIEW_REQUIRES_GIT` is what the UI renders. It is
checked **through the selected runtime**, never against the hub's filesystem: the workspace may be
on an SSH host, in a container, in WSL or on a paired machine, and a hub-side `fs` check would be
answering a question about the wrong disk.

## Deliberately out of scope

Present in a vendor's contract, not surfaced. Named here so a later cycle finds them without
protocol archaeology:

- **Codex service tiers.** `model/list` reports `serviceTiers` per model. Nothing renders or sends
  one; the account's own default applies.
- **Codex personality / collaboration modes.** Reachable through the app-server, not exposed.
- **Multi-root workspaces.** `thread/start` accepts several roots and `workspaceWrite` accepts
  several `writableRoots`. A chat has one workdir, so exactly one root is sent.
- **`AskForApproval`'s granular object.** The neutral levels use the coarse policy. The granular
  form (`mcp_elicitations`, `rules`, `sandbox_approval`, and the optional `request_permissions` and
  `skill_approval`) is where a finer-grained mode would go.
- **Claude's interactive approvals.** Claude Code has a real bidirectional control channel —
  `control_request` / `control_response`, with a `can_use_tool` subtype whose shapes the binary
  documents itself — and it is **not reachable from a host like this one**. Probed against 2.1.260
  on 2026-09-04: the routing decision is a single function, and the "an SDK host answers" branch is
  reachable only when `--sdk-url` is set, which the CLI allowlists to Anthropic's own backend
  (`--sdk-url rejected: … reserved for Remote Control worker processes`). Sending an `initialize`
  control request first — which the CLI answers in full over plain stdio — does not unlock it
  either.

  So a Claude turn that needs permission is denied by the vendor and reported, and
  `--permission-prompts none` states that outright rather than relying on a default that has
  already changed once. See **Permissions** below.

  The one remaining public route is `--permission-prompt-tool`, and it stays out of scope on two
  counts. It takes an **MCP tool**, so serving it would make MangoStudio part of the authorization
  path for an agent it does not own — authenticated request ids, replay protection, expiry, owner
  binding, fail-closed behaviour and a threat model, i.e. its own security feature rather than a
  flag in an adapter. It is also absent from printed `--help`, so no capability could honestly be
  derived by probing for it.

- **Claude's `--safe-mode`.** Disables the machine's own hooks, plugins, MCP servers and `CLAUDE.md`
  while auth, model selection and permissions keep working. It would close the inheritance limit
  above, at the cost of silently dropping the project memory and skills a workspace depends on, so
  it belongs behind a visible per-chat control rather than as an invisible default.
- **Claude session browsing.** The internal JSONL lives under an encoded `~/.claude/projects/<cwd>/`
  path the vendor documents as subject to change. Parsing it would be reading a private format.
- **Queuing a follow-up message for Cursor or Claude.** Sending input to either while a turn is
  running starts a new turn or has no owner to answer it — the model already working never sees
  it. That is a different product promise from steering ("redirects what is running now") and
  deserves its own name and its own copy, not the same button doing two things depending on the
  vendor.

## Availability

Discovery reports each target on its own merits — installed, signed out, unreachable, isolation
unproven — and the blanket `not-yet-available` gate is gone. It existed while hosting a turn
arrived in stages, because a selectable runner that could block on an approval nobody can answer is
worse than no runner at all. Its removal was the release-unit boundary.

`installed-but-unusable` is the one reason no adapter reports. It is inferred hub-side from a
matrix an adapter _did_ answer with: every adapter already states, per cell, why that cell is
refused, and this is what "every cell" adds up to. An **empty** matrix is a cold cache rather than
a finding, so it does not trigger it — reading one as a verdict would grey out a working target on
the first render after a restart.

`launch-refused` is the other hub-inferred reason. The runtime does not send it as a reason: it
sends `discovery.failureCode: "launch-refused"` on an installed descriptor (see the launch-refusal
rule under Discovery), and the hub turns that into the reason. A reason literal in the discover
result would break a hub that predates it.

### Remedies

A reason is a diagnosis. Every reason therefore carries a **remedy**: the next step, named as
something the interface can render as a control rather than as prose.

| Reason                    | Remedy              | What the user sees                               |
| ------------------------- | ------------------- | ------------------------------------------------ |
| `not-installed`           | `install`           | A link into `/environments/agents`               |
| `version-unsupported`     | `update`            | The same link; the recipes live there            |
| `signed-out`              | `sign-in`           | The vendor's own command, with a copy button     |
| `disclosure-required`     | `accept-disclosure` | The dialog that is already reachable             |
| `runtime-denied`          | `contact-admin`     | Who to ask                                       |
| `environment-unreachable` | `contact-admin`     | Who to ask                                       |
| `isolation-unproven`      | `contact-admin`     | Who to ask, plus the transport-specific guidance |
| `installed-but-unusable`  | `contact-admin`     | Who to ask                                       |
| `launch-refused`          | `none`              | Copy only: make the file executable or reinstall |
| `runtime-unsupported`     | `none`              | Nothing — the _runtime_ lacks the adapter        |

The map is `satisfies Record<ExternalAgentUnavailableReason, ExternalAgentRemedyKind>`, so a reason
added later cannot ship without someone deciding what to do about it. That is why it is data rather
than a `switch` at each render site: three call sites each falling through to "no action" is how a
new reason silently becomes a dead end.

#### A turn that ends signed out

A turn can also learn the account is signed out after it was sent: an ACP agent (Cursor, the
Antigravity CLI) answers the prompt with ACP's authentication-required error (for the Antigravity
CLI, from `session/new`, which is the only place its signed-out state is ever learned), and the SDK ends the turn with the code
`acp-auth-required`. The hub treats that exactly like the pre-send `signed-out` reason:

- **Mapping.** `externalRemedyForError` (shared) returns the `sign-in` remedy for that code and
  nothing for any other. The command is the target's `loginCommand` from the product descriptor,
  the same source the pre-send remedy reads, never text out of the vendor's error.
  `ExternalTurnTranscript.recordError` stores it as `remedy` beside `error` on the `external_turn`
  part, and the `external_error` stream chunk carries it as an optional `remedy`, so the live view
  and a reload agree.
- **What the user sees.** The turn footer shows the selector's "Installed, but signed out" words and
  the command with its copy button, in place of the raw code and message. The command is a text
  node: nothing the vendor wrote can become markup, a link or the command itself. MangoStudio
  never runs it, opens a browser or reads a credential.
- **Older peers.** The chunk field and the part field are optional. An older client ignores them and
  shows the raw code and message as before; a newer client against an older hub receives no
  remedy and does the same. No runtime wire message changed.
- **Same session, no retry.** The SDK keeps the session `Ready` and the hub never resubmits a turn
  that ended with the vendor's answer, so the user signs in out of band and sends again on the same
  session. If the agent answers auth-required again, the turn ends the same way again; nothing
  loops. Whether the vendor's long-lived process picks up a new login without being restarted is
  the vendor's behaviour; it was not exercised against a signed-out Cursor.
- **Cached state.** The hub drops its cached discovery answer for that environment and tells the
  owner's clients to refetch it (`createDiscoveryInvalidation`), once per such turn. It keeps no
  signed-out flag of its own: the next probe's verdict is what the app shows, and Cursor's
  probe often answers `unknown` rather than `signed-out`; the Antigravity CLI's always does.
- **Drift.** Runtime tests compare the hub's code literal with the SDK's `AUTH_REQUIRED_CODE` and
  the hub's Cursor command with the SDK profile's login text, so a change on either side fails CI.

The refusal a _send_ produces carries the reason as a field rather than interpolated into an English
sentence. `version-unsupported` is developer vocabulary; the client translates it from the catalog
it already has, and the English message stays as the fallback an External API consumer sees when it
renders nothing itself.

#### A send refused while the session opens

The preflight reads a cached descriptor; the runtime's `open` reads the machine as it is now, so a
login that lapsed, or a consent that was withdrawn, in between reaches the stream as a failed open
after the 200 is committed. `openRefusalFor` (hub) maps the failures that already have a
presentation onto an unavailable reason and its remedy, from the same tables as the selector:

| Open failure                                                                                                                                                                                                              | Reason                | Remedy                                   |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------- | ---------------------------------------- |
| `external_agent_signed_out` (the SDK's Claude and Codex harnesses return `Error::AuthRequired` at open, Cursor's and the Antigravity CLI's from `session/new`)                                                            | `signed-out`          | `sign-in`, with the target's own command |
| `external_agent_not_installed` (the runtime resolves the executable at every open, so this also covers an agent removed since discovery, and the launcher's own `ProgramNotFound` for one that vanished before the spawn) | `not-installed`       | `install`                                |
| `external_agent_version_unsupported` (the SDK's version gate, with the SDK's minimum as the structured `requiredVersion` detail)                                                                                          | `version-unsupported` | `update`                                 |
| `RuntimeConsentDeniedError` (the machine owner withdrew consent)                                                                                                                                                          | `runtime-denied`      | `contact-admin`                          |

The SSE `error` chunk keeps its English `error` sentence, which an older client still shows, and
gains the optional `unavailableReason`, `remedy` and, beside `version-unsupported`,
`requiredVersion`. The client says the reason in its own words (`externalUnavailableText`), a
`sign-in` remedy shows the command with the copy button, and `install` and `update` show the link
into the environments surface that owns the recipes, the same link the selector shows. The hub takes
`requiredVersion` from the runtime's structured detail of the same name (the SDK's own minimum, the
value discovery reports on the descriptor), trimmed and cut to 64 characters; when it is absent the
client says "a newer version". Nothing in the runtime's message is parsed or shown. The runtime's
own message for this kind names both builds ("expected version 0.166.0 or newer, received 0.162.1")
and the found one also travels as the optional `foundVersion` detail, for diagnostics only: the SDK
keeps the found value out of its sentence because it can be a line the CLI printed, so the runtime
echoes it only when it has the shape of a version token (letters, digits and `.`, `-`, `+`, `_`, up
to 64 characters, at least one digit) and otherwise keeps the SDK's sentence without the detail. The
chunk and the stored turn do not carry it; the selector already shows the found version from the
descriptor. The missing
executable has its own kind because the runtime's `tool_argument` is shared with workspace and
configuration refusals, which keep it and keep the generic sentence. Its code stays `INTERNAL`,
so the hub's wait for a lost connection, which keys on `UNAVAILABLE`, does not take it for one. The open is not retried, and the
next send opens again. Each of these four refusals shows the cached descriptor is stale, so the hub
also drops the cached discovery answer and refreshes the owner's clients, once, as a turn that ends
signed out does; without it one more send could reach the same refusal for up to 30 s. A failure
that names no state of the agent (the cap below, a launch failure) leaves the cache alone. Nothing
was persisted for the refused send, so there is nothing to reload.

A runtime still at its session cap after the hub's retry window (`external_agent_capacity`) says
nothing about the agent, so it has no unavailable reason and no remedy, and a reason added for it
would be a value an older client cannot present. The stream's `error` chunk names it by `code`
(`EXTERNAL_AGENT_CAPACITY_CODE`, the runtime's own kind, tied to the supervisor's by a runtime
test), and the client says, in its own words, that the maximum number of external agent sessions is
in use and that the person can close one or try again. A client that does not know the code shows
the English sentence. Like the other open refusals it is not stored, and the client keeps the
refusal on screen instead of re-reading the transcript. Every other open failure keeps the generic
sentence, and the stream's `error` chunk names its kind in `code` (the runtime's `external_agent_*`
kind, forwarded only when it has that shape, `isExternalAgentKindCode`), which the client shows as
plain text under the sentence for the person to quote to support. The review button's toast adds it
in parentheses. A failure the runtime gave no kind, such as an open timeout, shows the sentence alone.

| Open failure                                                                                        | What the user sees                                                                         |
| --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `external_agent_launch_failed` (an executable that exists but the operating system would not start) | the generic sentence and the kind; the failure is the launch itself, not a state to remedy |
| `external_agent_link_lost`, `_closed`, `_protocol`, `_vendor`, `_failure`                           | the generic sentence and the kind; nothing the product already presents describes them     |
| an open timeout (no runtime kind)                                                                   | the generic sentence alone                                                                 |

#### The review toast and a resubmission

The review stream turns its terminal `error` chunk into a thrown error so the repository panel does
not report a click as a success. A chunk that names an unavailable reason is thrown as an
`ExternalRefusalError` (an `ApiError` that also keeps the reason, the remedy and the build), and the
toast composes one line from the selector's words: the reason, then the sign-in command or the name
of the install or update action. A runtime at its session cap says its plain-words sentence. The
client also stops arming the deferred transcript re-read for such a refusal, which would have
replaced the card with rows that hold nothing of it. A re-read an earlier dropped stream already
armed for the same chat does run, and puts the refused send's rows back after the rows it read
(the hook remembers them per chat until the chat's next send starts); a row the server does hold
wins.

A resubmission after a dropped connection opens the session again (`reacquire`). Its refusal goes
through the same mapping as a first open. The turn is stored with the unavailable reason, the remedy
and, beside `version-unsupported`, the build (`ExternalTurnPart.unavailableReason`,
`requiredVersion`), the live stream carries them on the `external_error` chunk, so a reload shows
what the stream showed, and the footer renders them as the error card does. The error's `code` is
the runtime's kind instead of the hub's `turn-start` label. A refusal the runtime made itself (an
`UNAVAILABLE` carrying an `external_agent_*` kind) ends the submission after that one reopen; only
an `UNAVAILABLE` without a kind, which is how the connection manager says nobody is connected,
makes the loop wait for a connection. The other errors the hub records for a start that did not complete
(`turn-receipt` and `review-receipt`, and a review whose acceptance is unknown) are sent live as
the same `external_error` chunk, so they no longer appear only after a reload. Older peers: an
older client ignores the new fields and shows the code and message it always showed; a newer
client against an older hub receives none.

## Vendor pinning and drift

Every vendor surface an adapter depends on is **pinned, committed and diffed**, so a vendor upgrade
breaks a CI job rather than a user's turn. Three of the load-bearing facts here live on surfaces
that can move without notice: `codex app-server` is labelled `[experimental]` in its own help text,
`cursor-agent acp` is officially documented but **absent from `cursor-agent --help`**, and Claude's
permission modes changed meaning during the cycle that introduced them.

### Where the pins and the drift watch live

The vendor protocols moved to the External Agents SDK, and their pins went with them. The
recorded vendor contracts (Codex's generated API, the normalized Cursor ACP handshake, Claude's
declared flags and `auth status` shape) and the tooling that regenerates them live in the SDK
repository, [juliopolycarpo/mango-external-agents](https://github.com/juliopolycarpo/mango-external-agents).
Its "Vendor contract drift" workflow watches Claude and Codex (and OpenCode's ACP) in CI. Cursor's
ACP capture is recorded by hand, so its pin changes only when someone re-records it. This
repository consumes the SDK crates at an exact version and records no vendor contract of its own.

### The runtime half

CI catches drift on a maintainer's machine; users run whatever they have. Each adapter therefore
verifies its own assumptions at **discovery time**, and the answer is cached with the discovery
cache rather than paid per selector render.

| Vendor      | Probe                                                                                         | On mismatch                                                                                           |
| ----------- | --------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| codex       | `codex --version` against the pin                                                             | `version-unsupported`, with the required version                                                      |
| cursor      | `cursor-agent acp` answers `protocolVersion: 1` with the keys the reducer reads               | unavailable; **never a silent fall back to print mode**                                               |
| antigravity | `agy acp` answers `initialize` with the keys the reducer reads (the same ACP check as Cursor) | unavailable with the `antigravityAcpUnavailable` reason; a handshake failure never blames the version |
| claude      | `claude --help` declares every flag the turn's argv names                                     | `version-unsupported`; a missing _mode_ makes only the combinations needing it unsupported            |

A version number alone never makes a target unavailable where a probe can answer instead. The pin
records what was verified, and a build older than it whose surface is intact keeps working —
enforcing the number would grey out working installs every time a pin went stale, which is the
failure the drift job exists to make unnecessary. Codex is the exception, and for a stated reason:
its `initialize` carries no protocol version and the calls discovery makes cover none of the turn
surface, so there is nothing to ask that would prove more than the pin does.

The same asymmetry applies here. An **unexpected but additive** handshake result — a new capability
key, an unknown mode — is tolerated and logged. A **missing** expected capability is what makes a
target unavailable.

## The Rust runtime host

`crates/mangostudio-runtime-cold/src/external_agents/` hosts the same ten methods over the published
External Agents SDK (`mango-external-agents`, `mango-agent-claude`, `mango-agent-codex` and
`mango-agent-acp`, pinned exactly at 0.12.0). The SDK owns vendor protocols, harness lifecycle and
the idle-turn bound; the runtime owns authorized launch, consent, the session cap, the
per-turn payload budget and hard deadline, and the one mapper from SDK types to this wire.

The runtime hands the SDK its whole environment snapshot, and the SDK forwards only its allowlist
to a vendor child. Since SDK 0.7.1 that allowlist includes the XDG base directories (not
`XDG_RUNTIME_DIR`), `APPDATA` and `LOCALAPPDATA`, plus each ACP profile's documented home variable
(`CURSOR_CONFIG_DIR` for Cursor), so `cursor-agent` reads the login the user configured rather
than the default location's. Credentials still never cross. `adapter/environment_tests.rs` pins
both halves. Opening a Codex session or listing its native sessions also runs `codex --version`
before `codex app-server`. The runtime passes no discovery receipt, so an outdated build is refused
before it can write to `CODEX_HOME`. The probe runs inside that request's own deadline.

SDK 0.8.0 raises the Codex floor to 0.166.0 (`MINIMUM_CODEX_VERSION`) and makes every Codex
connection read `account/gatewayOAuth/read` successfully, after `initialized` and before any
authenticated request. A gateway the SDK finds not ready surfaces as signed out; the runtime
neither logs in nor opens a browser. The runtime's test launchers answer both with the SDK's
`mango_agent_codex::testing::VersionAnsweringLauncher` and `adapter/test_support.rs`'s
`codex_initialize_result`/`codex_gateway_ready`. A fake that claims an older build or answers the
read with an empty result fails with a version or sign-in refusal instead of opening.

The SDK also reports a launched process tree it could not end as `Error::Teardown`, apart from
`Error::Launch` (a failed start). `GuardedProcessLauncher` therefore returns `Teardown` from `wait`
and `kill`. The mapper keeps the code and kind the hub saw before (`UNAVAILABLE`,
`external_agent_launch_failed`), so the wire does not move.

A start can also fail after a child exists, when `execve` fails behind the start gate. The
launcher then ends the child and waits for the empty-tree proof. If that proof does not arrive,
`spawn` returns `Teardown` with the child's pid and the start failure in its message, instead of
`ProgramNotFound` or `Launch`: a version probe fails with `external_agent_launch_failed` and
discovery answers neither "not installed" nor `launch-refused` while a process may still be
running. A start is cancelled only by dropping the `spawn` future, so the same failure on an
abandoned start has no caller left to receive it.

SDK 0.9.0 splits a failed start in two: `Error::ProgramNotFound` for a program that does not exist
and `Error::Launch` for every other failure. Through 0.8.0 the version probes read any `Launch` as
"not installed". Since 0.9.0 they read only `ProgramNotFound` that way and return the rest from
`discover`; see [Discovery](#discovery) for how the launcher chooses and how `Backend::discover`
reads the answer. The runtime's test launchers use the SDK's `FakeLauncher::missing_program()` for
a missing CLI and `FakeLauncher::refusing_launches(..)` for one that will not start: an unqueued
`FakeLauncher::new()` launch is a `Launch` now.

SDK 0.10.0 writes every JSON-RPC frame with its members in one fixed order (`jsonrpc`, `id`,
`method`, `params`) in every build, where it used to sort them in a build without
`serde_json/preserve_order`. The runtime build already had that feature (the ACP schema crate turns
it on), so its frames keep their bytes; nothing here reads a frame's member order, only substrings
such as `session/prompt`. The same release makes the Claude prompt line and `--mcp-config` file
fixed-order and passes a `--json-schema` text through as written. The runtime sets no schema, no MCP
server and no `native` configuration, so none of those paths run. The stdio link now refuses a
message holding a line break before writing, which compact JSON frames never do.

SDK 0.11.0 caps the activities one turn holds open at 1,024. A turn that starts more closes every
activity it reported, then ends with an `error` event coded `codex-activity-overflow`,
`claude-activity-overflow` or `acp-activity-overflow`, whose message names the limit and the count
reached. The mapper forwards the code and message as they are (`retryable: false`), and the hub
shows them like any other vendor failure; only `acp-auth-required` carries a remedy. The same
release makes a lost process reaper an `Error::Teardown` from the SDK's own launcher. The runtime
does not use that launcher: its guarded launcher already answers a failed OS wait with
`Error::Teardown` and an owner that vanished before publishing the exit with `Error::Closed`, never
an empty status. The SDK's own RFC 3339 reader for ACP session listing now refuses a Unicode-minus
offset and text over 128 bytes, so such a session is listed without a timestamp; the mapper already
treats `updated_at` as optional.

SDK 0.12.0 adds the `antigravity` ACP profile (Antigravity CLI, launched as `agy acp`), which this
runtime does not offer yet, and `websocket::dial_bounded`, which it does not call: it links only
the stdio transport. The Codex thread config now serialises every object sorted by member name in
every build, and ACP permission answers go through `Responder::answer_with`. The runtime sets no MCP
server or `native` configuration, Codex reads the config as keyed objects, and nothing here reads a
frame's member order, so the wire meaning is unchanged.

`EventKind::StructuredOutput`, which the SDK emits only when a host passes a JSON schema to a
Claude turn, has no wire event; the runtime passes none and the mapper drops it explicitly.

The product consumes `port.rs`'s `AgentBackend` and `AgentSession` operations for discovery,
opening, native history, turns/reviews, responses, steering, cancellation, close and account usage.
Discovery, accepted configuration, capabilities, commands and events use the existing Rust wire
contracts. `interactions.rs` keeps permission decisions separate from question answers. Product
unit tests construct owned backend/session/stream fakes, without SDK harnesses or process handles.

The private `adapter/` contains the four SDK crate imports, concrete harnesses, SDK session and
stream owners, conversions and `GuardedProcessLauncher`. The custom launcher's fresh consent
check, Unix guardian and Windows Job containment remain in force. The architecture test
`tests/external_agent_sdk_boundary.rs` rejects SDK references in product source and tests, including
re-exports, aliases and qualified types. Its only executable fixture exception is
`examples/fake_cursor_agent.rs` and `examples/fake_antigravity_agent.rs`; SDK-specific fixtures
otherwise live under `adapter/`.

The supervisor owns session admission, authorization, consent and durable submission
receipts. It owns each `TurnStream` until draining finishes, including after a hub stops listening.
The adapter pulls mapped events from the existing SDK stream and command subscription, preserving
order and backpressure without a second queue. Dropping the owned stream drops its SDK observation
owner; the SDK and guarded launcher retain native abandonment/containment responsibilities.
Cancellation remains a distinct session operation. During discovery/open/history calls, the
adapter propagates the owned host cancellation while continuing to poll the same SDK operation
through the supervisor's cleanup grace, without a background cancellation task.

`failure.rs` keeps cause, retry advice, observed dispatch, session usability and cleanup outcome
separate from the wire error. Absence of observed dispatch stays unknown. The adapter retains an
SDK cleanup handle while bounded kill/wait runs, reports an unconfirmed cleanup explicitly, and
never hands a process control to product services. The guarded launcher still owns an unconfirmed
process tree and reaps it on drop or runtime shutdown.

One rule reconciles a leftover child on all three harnesses: `failure::settle` branches on the
SDK error's `cleanup_control()`, never on the target. Since SDK 0.7.0 a Claude `cancel`, `close` or
`start_turn` whose stop cannot prove the child gone returns `Error::CleanupRequired` as Codex and
ACP do, with the stage that failed (an `Error::Timeout` for one that ran out, or the host control's
own error) as its `cause()`. Before, Claude returned the bare timeout or control error, so no
handle reached the adapter and the child was left to the guarded launcher's drop. For `cancel` and
`start_turn` the wire code still follows the cause (`TIMEOUT` for a stage that ran out), and
`cleanupRequired` stays on the error only while the adapter's own kill and wait have not settled; a
failed `close` is reported by the supervisor as `INTERNAL` with `cleanup failed` and the cause's
message, as for Codex. `claude_stop_tests.rs` pins the Claude rows against the Codex ones. A
runtime `close` is the only caller of the SDK's `close` per session (`close_live` claims it once),
so `Deadlines::close_after_pending_launch`, the bound of a later Claude `close` over a late child's
stop, is not a term of the close bound. The late child's failed stop reaches the `start_turn` that
owns the launch; if the hub session ends first, that handler is dropped after the protocol
session's handler grace and the SDK's drop path reaps the child instead (once, through its
control; a kill the control refuses is left to the guarded launcher, which reaps on drop or
shutdown). `abandoned_start_tests.rs` proves it over a launcher held at the launch.

A definitely unsubmitted turn or review with a deterministic input/configuration refusal ends that
message once as `external_agent_turn_refused`. Its receipt is forgotten so a corrected request can
use the healthy session. Busy, accepted or uncertain dispatch, spent sessions and cleanup-bearing
failures preserve their separate handling. Spent-session classification follows both operation and
cleanup wrappers; settling a cleanup handle does not make a closed session usable again. Native
reviews use the Hub's existing submission admission and recovery ledger before dispatch.

The Hub's terminal fallback settles remaining running activities and reasoning for every terminal
status while preserving explicit activity results. Terminal creation maps a timeout, a Hub-observed
deadline or a remote `UNAVAILABLE` reply to `runtime-unavailable`. A locally observed closed
transport reports `disconnected`; revoked terminal consent reports `unavailable`. Other remote
refusals keep their own error codes. A vendor-session failure alone does not establish that its
runtime environment is dead.

These product facts come from SDK operations inside the adapter:

- **Codex account fingerprint.** Discovery goes through `AgentBackend::discover`; its private
  factory makes Codex run `CodexHarness::discover_with_account`. The key is
  `host_local_digest_key`'s hex text as bytes (an HMAC of the home identity under the host secret),
  read again for every Codex discovery, and `account.planType` comes with it. The email is only the
  HMAC input inside the SDK. When the home or the secret cannot be read, discovery runs under a
  fixed plan-only key and drops its fingerprint: the plan still arrives and no fingerprint is sent.
- **Account limits.** `credits`, `spendControl` and `resetCredits` are relayed with times in
  epoch milliseconds and at most 64 reset-credit rows. Per-limit buckets and `reachedType` have
  no SDK source and stay absent.
- **Progress.** Codex command, MCP and patch progress arrive as coalesced `activity_updated`
  events, at most one per 5 s per activity, each with up to the last 2,000 characters. The bound
  is on characters, not bytes. One activity with mostly ASCII output fits the payload budget for
  the whole one-hour hard deadline (about 1.6 MB for 720 updates). Output that is mostly non-ASCII
  or JSON-escaped, or several activities streaming at once, can reach the limit sooner. At the limit the runtime ends the turn with its own
  `adapter-stream` error ("External-agent turn exceeded its persisted payload limit.") and cancels
  the vendor turn.
- **Turn endings.** A turn the SDK ends for silence, or for a lapsed approval, arrives as
  `Cancelled { reason: Timeout }`. The runtime reports it as an `adapter-stream` error, "External-agent
  turn exceeded its idle timeout.", as the TypeScript supervisor did, not as a bare `cancelled`.
  An ACP turn stopped at `max_tokens`, `max_turn_requests` or `refusal` ends with an `error`
  whose code is `vendor-turn-incomplete` and whose `vendorCode` is the stop reason. The turn
  footer shows the code and the message.

- **Close bound.** A session's vendor close is bounded by the SDK's own worst case for its
  harness, plus the supervisor's 2 s cleanup bound. `close_budget` in `adapter/backend.rs` asks each
  harness crate for `Deadlines::from_limits(&limits).close_worst_case()` with the `Limits` the
  backend runs with, so the runtime keeps no copy of the SDK's tables and a change to what a close
  waits on moves the bound with the SDK. The supervisor's timer starts at the call to the SDK's
  `close` (for a requested close or a revocation, the cleanup of an open that finished late, and
  a registration refused after the open finished, alike) and nothing waits for a turn first, so the number that fits is the one the SDK measures
  from that call: 29 s for Cursor (ACP), 36 s for Codex and 24 s for Claude at the default 2 s
  `kill_grace` and 5 s `shutdown_timeout`, or 31 s, 38 s and 26 s with the cleanup bound. The
  figures the old formulas used, 34 s for an ACP agent's exit to `Closed` and 41 s for a Codex
  inbound overflow to `Closed`, are measured from that event, not from a close; a `close` called
  inside those windows is still bounded from its own call. The bound was 36 s, 43 s and 26 s under hand-written copies of
  the guides' tables, and 9 s for every target under 0.5.0. A close that exceeds its bound is
  reported as failed and frees the slot while the SDK may still be reaping, so the bound has to
  cover the documented path. The cleanup bound stays because the adapter settles a failed
  close's cleanup handle inside the same timed span, and the adapter spends only half of it
  (`failure::close_settle_bound`) so the supervisor's timer always ends strictly after the
  adapter's: a close that used the whole SDK budget and then met a control that never answers
  reports the stage and the unconfirmed cleanup, never the timer's "did not finish".
- **What the hub waits for.** The runtime's close can take longer than the hub's 30 s
  `CALL_TIMEOUT_MS` (up to 38 s), so the hub does not tie its own wait to it. `teardown` drops the
  hub's record and tells the turn before it asks, and `closeRemote` waits 10 s (`CLOSE_WAIT_MS`), or
  5 s while the hub stops (`SHUTDOWN_CLOSE_WAIT_MS`, inside the 15 s stop budget, after the 5 s
  grace the hub gives running replies). A close the hub
  stopped waiting for is logged as `session_close_unconfirmed` at info level and swallowed, never
  shown to the user; any other failure of the call stays `session_close_failed` at warn. The wait
  holds the callers that await a reap (`ensureSession` after a binding change, and the chat update)
  for at most that long, about the order of the runtime's old 9 s bound. The runtime carries no
  cancel token into `close_session`, so it finishes the close and frees its own slot when the SDK is
  done. Until then that slot still counts against the runtime's cap of four sessions, so an open
  that follows the reap can be refused with `external_agent_capacity`. The hub retries only that
  refusal, once a second for up to 42 s (`CAPACITY_RETRY_MS`: the longest close bound the runtime
  enforces, 38 s, plus the 2 s a cancelled open can still hold its slot while it settles, plus a
  2 s margin), and a reap of the chat ends the wait. Nothing is counted twice. The hub cannot
  read the runtime's limits, so that number is a literal in `external-session-manager.ts`; a
  runtime test (`adapter/hub_retry_window_tests.rs`) reads it back and fails when it differs from
  the longest per-target close bound at the limits production passes plus those two terms, so an
  SDK deadline change or an edit on either side cannot drift silently. No handshake or capability
  carries the bound: the session cap is not advertised either, and a new field would be a wire
  change for a value the open path does not otherwise need. Cancel is unchanged: the hub
  terminates the turn first and does not wait for the cancel call, which the runtime does not
  bound itself.
- **Revocation and abandoned closes.** The consent watcher runs the revocation close on its own
  task, so a slow close does not hold the next consent poll or the shutdown that follows the hub
  session ending. A close dropped mid-flight because the hub session ended frees the session's
  slot and answers every other closer.
- **Shutdown.** Runtime shutdown does not wait for those bounds. Every launched child has an owner
  registered with `Release`; at 2 s after shutdown begins the owner stops serving interrupts and
  force-kills the process group, and it stops waiting for the empty-tree proof at 2.75 s, inside
  the 3 s `SHUTDOWN_BUDGET`. A tree still not proven empty is ended by the Unix guardian's
  parent-death lease or the Windows kill-on-close Job.

- **ACP turn errors and names.** An agent that answers `session/prompt` with a JSON-RPC error ends
  that turn with `acp-request-failed` and the session stays usable: the runtime never closes a
  session on a turn error, so the next turn runs on the same child. The one exception is ACP's
  authentication-required code (`-32000`): since SDK 0.6.1 it ends the turn with
  `acp-auth-required`, the message `authentication required; to sign in:` followed by the
  profile's login command (`cursor-agent login` for Cursor, `agy acp --login` for the Antigravity CLI) and none of the agent's own text,
  and `vendorCode` `-32000`; the session still stays usable. The hub presents that ending as a
  signed-out agent (see "A turn that ends signed out" above) instead of a raw code and message.
  An ACP tool call is named by
  the agent's own `name` when it sends one and by its title otherwise, so the activity label of a
  call that now carries a name changes from its title to that name.
- **ACP outbound allowance.** `ACP_OUTBOUND_BUFFER_BYTES` (55 MiB) bounds one outgoing ACP frame.
  The SDK lets the queue, the frame being written included, hold twice that, so one ACP session
  can hold up to 110 MiB of outgoing frames.

- **Notices.** An SDK `Notice` (a retry announcement, a rate-limit warning, an unreadable agent
  update) is vendor text for the person, not part of the answer. It maps to the `notice` event
  with `info`, `warning` or `error` (a severity the SDK has no arm for is `info`; the vendor's
  spelling never crosses), a title of at most 256 and a description of at most 4,096 code points.
  The relay forwards the first eight notices of a turn and drops the rest before they are charged to
  the turn's payload budget (`NOTICES_PER_TURN` in `turns.rs`, tied by a test to the hub's
  `MAX_EXTERNAL_NOTICES_PER_TURN`), so a vendor that repeats itself cannot end the turn with asides.
  The hub projects it to the `external_notice` chunk and both the live reducer and
  `ExternalTurnTranscript` keep it as an `external_notice` part, at most eight per turn, rendered
  as plain text with the severity as tone. It is never message text, so no replay hands it to a
  model, and an `error` notice does not end or fail the turn.

### Method map

| Method                                 | Rust handler                            | Most discriminating Rust tests                                                                                                                                                                                                        |
| -------------------------------------- | --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `external-agent.discover`              | `supervisor.rs` `discover`              | `discovery_omits_a_failing_target_and_keeps_the_rest`, `a_stalled_probe_costs_only_its_own_target_and_is_told_to_stop`, `codex_discovery_sends_the_fingerprint_the_typescript_adapter_stored`                                         |
| `external-agent.open`                  | `supervisor.rs` `open`                  | `an_unauthorized_workspace_is_refused_before_any_lookup_or_launch`, `concurrent_opens_of_one_id_share_one_launch`, `an_open_that_finishes_after_a_close_was_requested_is_closed_not_registered`                                       |
| `external-agent.turn`                  | `turns.rs` `turn`                       | `a_turn_streams_ordered_events_and_an_approval_round_trips`, `a_repeated_client_message_id_answers_without_a_second_turn`, `a_session_that_can_run_no_more_turns_is_closed_and_reported_lost_not_resendable`                          |
| `external-agent.respond`               | `turns.rs` `respond`                    | `a_response_is_refused_for_an_unknown_request_or_another_turn`, `a_single_choice_question_is_a_card_answered_as_a_question_never_as_a_permission`                                                                                     |
| `external-agent.steer`                 | `turns.rs` `steer`                      | `steering_is_answered_not_thrown_when_it_cannot_land`, `a_duplicate_steer_waiting_on_one_that_fails_in_transit_receives_its_failure`                                                                                                  |
| `external-agent.start-review`          | `turns.rs` `start_review`               | `a_review_on_a_target_without_native_review_is_refused_before_any_reservation`                                                                                                                                                        |
| `external-agent.cancel`                | `turns.rs` `cancel`                     | `cancelling_a_turn_ends_it_with_the_marker_before_completion_and_frees_the_session`, `a_cancel_for_a_turn_that_is_no_longer_running_never_stops_the_current_one`                                                                      |
| `external-agent.close`                 | `supervisor.rs` `close_session`         | `closing_a_live_session_is_idempotent_and_awaited`, `closing_an_opening_session_cancels_it_and_waits_for_it_to_settle`                                                                                                                |
| `external-agent.list-sessions`         | `supervisor.rs` `list_sessions`         | `listing_sessions_never_opens_a_conversation_and_authorizes_its_workspace`, `listing_an_acp_target_without_a_workspace_is_refused_before_any_launch`                                                                                  |
| `external-agent.refresh-account-usage` | `supervisor.rs` `refresh_account_usage` | `account_usage_without_a_live_session_is_nothing_to_report`, `account_usage_refuses_a_live_session_of_another_target`, `account_limits_carry_credits_spend_control_and_reset_credits_in_milliseconds`                                 |
| `external-agent.event` topic           | `turns.rs` relay                        | `concurrent_emitters_never_reorder_or_skip_a_sequence`, `a_refused_frame_spends_no_sequence`, `a_turn_past_the_persisted_budget_ends_with_its_own_error_and_is_stopped`, `a_long_streaming_command_stays_inside_the_persisted_budget` |

Product tests live in `product_tests.rs`, `turns.rs`, `isolation.rs` and
`hub_authority_tests.rs`. SDK-specific supervisor fixtures live in `adapter/integration_tests.rs`;
launcher, mapping and key fixtures also stay under `adapter/`.

### Compiled-runtime qualification

`apps/api/tests/integration/services/rust-runtime-external-agents-qualification.integration.test.ts`
drives the compiled binary with the hub's own session manager, approval registry and turn
controller. The vendor is `crates/mangostudio-runtime/examples/fake_cursor_agent.rs`, a
`cursor-agent` that pipes its stdio through the SDK's `FakeAcpAgent`, so the runtime discovers,
authorizes, launches and drives it exactly as it would the real CLI.

- **stdio:** an answered approval completes a turn, a user cancel while the vendor waits on its
  question ends the next one `cancelled-by-user`, a third turn runs on the same session, and close
  leaves no live session. Machine-side consent withdrawal ends a waiting turn and closes the
  session.
- **direct-URL serve** (same file) and **paired connect**
  (`apps/api/tests/integration/routes/rust-runtime-qualification-connect.integration.test.ts`):
  the transport's own `hub.workspace.authorize` binding admits the chat's workdir and an answered
  turn completes.

`cargo-shim.yml`'s real-binary job runs these on macOS and Windows. Ubuntu runs them in the
ordinary CI shards against the debug runtime and `fake_cursor_agent` built by
`local-runtime.yml`. Both lanes build the stand-in in a separate `cargo build --example`
invocation, so the SDK's `testing` feature never reaches the binary under qualification.

`examples/fake_antigravity_agent.rs` is the same kind of stand-in for `agy`, dressed as the CLI
1.5.25 as captured live on 2026-12-06: the committed `initialize` capabilities (snake_case
duplicates included), the mode and select options of `session/new`, the update order of a real
turn and one permission question per turn. It prints the bare `1.5.25` for `--version`. The
qualification lanes do not drive it yet; its own unit tests pin the shapes it replays, and
`adapter/acp_turn_tests.rs` covers the signed-out open (`-32000` from `session/new`) through the
real harness.

`rust-runtime-external-agents-live-smoke.integration.test.ts` is the separate, authenticated
evidence: opt-in through `MANGOSTUDIO_LIVE_AGENT_SMOKE=claude,codex,cursor`, it runs a one-word
turn against the signed-in CLIs on the machine, cancels a streaming Codex or Cursor turn and sends the next one at once, and never runs in CI.

The same file observes the refusals the fake-driven tests only assume, through the real runtime and
the hub's own selector and send path. `MANGOSTUDIO_LIVE_AGENT_REFUSALS` names the cases:
`codex-signed-out`, `claude-signed-out` and `cursor-signed-out` point the vendor's config home
(`CODEX_HOME`, `CLAUDE_CONFIG_DIR`, or `HOME` and `XDG_CONFIG_HOME`) at an empty scratch directory the
test creates, and `codex-outdated` puts an older official `codex` first on `PATH` from the directory
`MANGOSTUDIO_LIVE_OUTDATED_CODEX_DIR` names. Nothing signs in or out and no credential is read. Each
case checks the selector, the pre-send check where the selector refuses, and the open that the runtime
refuses with `external_agent_signed_out` or `external_agent_version_unsupported`, down to the `error`
chunk's reason, remedy and required version.

`codex-outdated-reopen` drives the refused reopen: a normal Codex turn on the signed-in account, then
the first runtime is killed between the open and the submission of a second send, as a runtime that
restarted would be, and the hub's reopen reaches a second runtime whose `codex` is the older one. It
asserts the live `external_error` chunk, the stored turn part after a transcript read, that the two
match, and that the hub reopens once and does not back off. The second runtime has an empty
`CODEX_HOME`, because the SDK starts `codex app-server` before it gates the version and an older
app-server writes state under the home it runs in.

`codex-child-killed-between-turns` ends the vendor's own process instead: a normal Codex turn on the
signed-in account, then the `codex app-server` the runtime started (found below the runtime pid by
its executable, never by name alone, so the developer's own sessions are out of reach) is killed, and
the same chat sends again. It asserts that the hub reopens exactly once, that the turn completes with
no error chunk, that the vendor process now running is not the one that was killed, and that the
stored turn is `completed`.

`claude-reopen-after-connection-drop` covers Claude's strict resume: a first turn gives the model a
random code word, the first runtime is killed between the open and the submission of the second
send, and the second send on the hub's reopen over a second plain runtime must complete, repeat the
code word (Claude's usage is per run, so recall is the evidence that the conversation continued),
reopen once, and carry no `conversationReset`.

`claude-reopen-after-killed-turn` is the other half. After a turn that gave the model a code word,
a second turn asks for a long answer ending in a random token, and the runtime is killed on its
first streamed text, which is a kill the vendor does not get to finish. A second runtime starts, and
a third send asking for the code word must complete as a new conversation: it announces
`conversationReset: nonresumable`, does not know the code word, and does not produce the token only
the cut-off work would have ended with. A cancel through the stop button is not used because on Linux
it interrupts cleanly most of the time, so a forced stop cannot be produced on demand.

A runtime-side consent withdrawal reaches the hub as the vendor ending the turn early
(`interrupted`), not as `consent-revoked`: the wire has no event that carries why the runtime
stopped a turn. The hub's own withdrawal path still ends turns `consent-revoked`.

The consent watcher reads `externalAgents` through the shared bounded, coalesced `ConsentReader`,
like the MCP, terminal and install watchers: only an explicit denial closes sessions, and a read
that does not finish within `CONSENT_READ_TIMEOUT` keeps them until the next poll. Launch-time
consent has two reads. The dispatcher's authorization guard makes the bounded read before
`external-agent.open` runs, and treats an inconclusive read as missing consent. The launcher then
re-reads consent synchronously immediately before the vendor child executes, failing closed, as
the terminal and command launch checks do. That second read is not time-bounded. If the store
hangs between the two reads, each vendor launch waiting on it holds one blocking permit until the
read returns. This is an accepted asymmetry with the watcher.

### Cancellation on Windows

Cancelling a turn is a protocol request for Codex (`turn/interrupt`) and Cursor (ACP
`session/cancel`), so neither depends on a process signal. The compiled qualification covers ACP
cancel-and-continue on Windows. Authenticated Codex or Cursor smoke is separate and must be repeated
for each runtime and SDK release. A historical pass does not qualify a later SDK pin. If a
Codex cancel does not settle, the SDK tears the session down and it is reported lost (below). Claude has no protocol cancel: the SDK interrupts the
process, and the Windows launcher reports interrupt as unsupported
(`windows_interrupt_is_unsupported_and_kill_ends_the_job`), so a Claude cancel on Windows is a
forced termination of the process tree.

A forced Claude stop — on Windows always, elsewhere when the interrupt does not settle — leaves
that vendor session **nonresumable**: the SDK refuses every later turn on it, before anything is
dispatched. The runtime then closes the session and answers the next send with the session refusal
below, in its `nonresumable` state. A session the SDK sealed itself — Codex does after losing its
app-server or a cancel that never settled — takes the closed path instead. What the reopen finds
depends on the harness; see the next section.

### A vendor process that ended between turns

The runtime has no event for this: nothing reports a vendor process that ends while no turn runs, so
the hub learns of it only when the next send reaches the session. The runtime answers that send with
the `tool_argument` refusal it always gave, now carrying `details.session` — the session could not
run the turn, and nothing was dispatched — and closes the session. The detail has two states, shared
with the hub through the runtime contract (`errors.externalAgentSessionDetail` and
`errors.externalAgentSessionStates`):

- `closed`: the session is gone (the vendor process ended, or the SDK sealed it). The conversation
  may still exist.
- `nonresumable`: the SDK refused the turn because a forced stop tainted the session (the Claude
  case above). The stored conversation cannot be continued through it.

The submission treats either as a reopen, once per state, exactly as it treats a dropped
connection: it retires the session (`ExternalSessionHandle.retire`, a reap that does not end the
turn being submitted), reopens through `reacquire`, and submits the same `clientMessageId` on the
new session. The reopen asks for the resume mode of the target, from one table
(`external-resume-policy.ts`, typed over every target so a new one does not compile until its row
is chosen): Claude resumes **strictly**, because its harness refuses a fallback resume outright
(the External Agents SDK's `docs/harness-claude.md`, "Fallback is explicitly unsupported"); Codex,
Cursor and the Antigravity CLI resume with `fallback`, and an adopted session stays strict. Runtime tests pin each row
against the real harness. What the two states do:

- `closed`: the continuation row is kept and the reopen resumes the stored conversation.
- `nonresumable`: the hub drops the continuation row and reopens **without a resume reference**, so
  the turn runs in a new vendor conversation in the same send. That is one extra open, bounded by its
  own one-shot budget, and no loop: a `closed` refusal, then a strict reopen, then a `nonresumable`
  refusal, then the fresh open; a third refusal ends the turn `session-lost`. The runtime reports
  `nonresumable` for a `Cancelled` refusal that is not the host's own shutdown; a turn racing a
  shutdown is `closed` and keeps its conversation.

For one `clientMessageId` the hub takes the turn on at most three sessions: the first, one
replacing a `closed` one and one replacing a `nonresumable` one. That is the bound on sessions. The
open requests are not bounded by a count: a runtime at its session cap answers an open with a
capacity refusal, and each open retries once a second for 42 seconds (`CAPACITY_RETRY_MS`), so one
session can cost up to that many requests, inside a 42-second window per session. A dropped
connection between attempts reopens as before and is bounded by the connection coming back, not by
these budgets.

A refused reopen goes through the same mapping as a first open (the refusal card), including a
consent withdrawal the hub has not seen yet: the reopen's open is denied, the send ends
`consent-revoked`, and no session opens for the revoked target. The reopen happens only for the
first request of an attempt and only for an ordinary turn:

- A second refusal in the same state ends the turn `session-lost`, as before, and drops the
  continuation; there is no loop.
- A refusal that follows a request the hub sent without an answer never reopens, because that
  request may have been accepted.
- A native review keeps its one-call policy and never reopens. The `session` detail is added only to
  a turn refusal; `respond`, `steer` and `cancel` refusals carry none because nothing reads it there.
- A vendor process that ends during a turn is a stream error on that turn and is not replayed.

#### A conversation that must not be resumed

The Claude CLI documents that resuming a session "continues the turn that SIGTERM left unfinished".
The SDK refuses further turns on a session whose child it had to kill, but that refusal lives in the
runtime session's memory; once the session is gone (a dropped connection, a runtime or hub restart)
a strict resume of the stored conversation would carry on work the user stopped. The SDK does not
report how a stop ended (`cancel` returns nothing, the cancelled marker carries only a reason), so
the hub cannot tell a clean interrupt from a kill and treats every end that may have killed the
child as one.

The continuation row therefore carries `unresumable`. For a target whose harness continues a killed
turn on resume (Claude; the policy table's `continuesKilledTurn`, held to the SDK by runtime tests:
a forced Claude stop leaves the session refusing turns, while a Codex or Cursor cancel leaves it
running them), the hub sets it when a turn ends `cancelled-by-user`, `interrupted`,
`runtime-disconnected`, `hub-restarted`, `acceptance-unknown`, `sequence-gap`, `limit-exceeded`,
`consent-revoked` or `session-lost`, and when it ends `vendor-error` after the vendor accepted the
turn, **except** for the codes the vendor's own failed result gets (`claude-error` and the four
`claude-error_*` subtypes: the vendor finished the turn and reported the failure). The rule is
inverted on purpose: the runtime stops a turn itself on its hard and idle timeouts, a payload
overflow and an invalid event (all reported as `adapter-stream`), a broken stream or a process that
ended without a result is a kill, and a code a later SDK adds is unknown, so everything but the
allow-list marks the row. The list lives at the JSON strings path
`errors.externalAgentFinishedTurnErrorCodes` in
`apps/shared/src/runtime-contract/generated/strings.json` (not a TypeScript contract export),
mirrored in Rust, and a runtime test holds it to the
codes the SDK's reducer gives a failed result. A refusal at start, before the vendor accepted a
turn, ran nothing and does not mark.

The mark is written before the turn's message settles; a turn the hub stopped watching is marked by
the boot sweep, by chat rather than by the stored session id because a reopen inside the send
re-points the turn at a new session in memory before any event is written. The write is
conditional on the runtime session that ran the turn, so a stale end cannot mark a conversation a
later open replaced. If the store refuses the write, the session handle keeps the mark in memory and
the next open of that chat in the same hub process starts a new conversation and retries; a hub
that restarts before any write succeeds loses that memory, which is the one window left. A turn that
completes on the same session clears the mark, since the SDK would have refused it on a killed one.

The next open of a marked row sends no resume reference, reports `conversationReset: nonresumable`,
and writes the new conversation unmarked. A clean interrupt followed immediately by a lost session
therefore also opens fresh: that is the price of not seeing the stop outcome, and it ends as soon as
a turn completes. The same rule bounds the lazy-resume failure below: a stored conversation the
vendor no longer has fails one send and marks the row, so no later send, on whatever runtime, fails
the same way.

A Claude strict resume is lazy: the open cannot tell whether the stored conversation still exists,
and a conversation that is gone shows up as a stream error on the first turn, after the vendor
accepted it. The hub does not replay that turn, since the SDK has no conclusive cannot-resume
signal and a replay could hide an authentication, transport or acceptance-unknown failure. That one
send fails; the row is marked, so the next send opens a fresh conversation.

When a reopen could not continue the earlier conversation, the turn says so. The hub reports
`conversationReset` (`nonresumable` or `unavailable`) on the `external_session_started` chunk and on
the stored `external_turn` part, and the turn footer renders the notice from the app's own copy.
`nonresumable` is the hub's deliberate fresh open, also when the stored conversation belongs to
another account, machine or folder; `unavailable` is an open that sent a resume
reference and came back with the harness's `fallbackReason` (an eager harness that fell back). A
Claude open's `resumed: false` alone does not raise the notice: it only means the resume is
unconfirmed. The notice describes the send, not the session: a session reports its reset once, to
the first turn that uses it, and a later turn on the same session continues the conversation that
turn started. Inside one send a reset stays until a later session reports its own, because the reply
still has none of the earlier messages. The first `external_session_started` chunk precedes the
reopen and names the session that was replaced, so the hub announces the session again after the
reopen, and the client updates the existing turn part (session id and notice) rather than adding a
second one. The stored turn is rebound to the session that ran it, so the live view and a reload
agree.

Graceful interruption on Windows stays tracked separately and is not required unless a bundled
launcher comes to depend on it.

### Windows script entry points

Cursor's Windows installer puts its CLI in `%LOCALAPPDATA%\cursor-agent` as PowerShell scripts
(`agent.ps1`, `cursor-agent.ps1`); some installs also add `.cmd` shims that run those scripts. The
runtime supports that layout as follows:

- **Discovery.** On Windows the Cursor definition also searches `cursor-agent.ps1` after every
  `PATHEXT` name in each directory (so a `.cmd` or `.exe` beside it still wins), and searches
  `%LOCALAPPDATA%\cursor-agent` after `PATH`, read from the probing environment snapshot. A script
  found only there reports `installed-but-not-on-path` and still launches. `agent.ps1` is never
  searched: `agent` is a name other CLIs install too, and a probe runs the script it finds. No
  other vendor searches `.ps1`.
- **Shared names trust `PATH`.** When several vendors install the same binary name (`agent`),
  the `PATH` winner is replaced only if its `--version` does not read as this vendor's; a later
  installation that does read then wins. A different vendor's binary earlier on `PATH` whose
  version line happens to parse as this vendor's still wins, because a version string is the
  only identity the probe has. Telling them apart would need a vendor-specific fingerprint.
- **Launch.** A `.ps1` cannot be started by `CreateProcessW`. The Windows Job spawner
  (`crates/mangostudio-runtime-core/src/subprocess/powershell_script.rs`) rewrites it to
  `<SystemRoot>\System32\WindowsPowerShell\v1.0\powershell.exe -NoLogo -NoProfile
-NonInteractive -ExecutionPolicy RemoteSigned -File <script> <args...>`. The interpreter is
  named by full path, never searched for. The script path must be absolute, and a verbatim
  `\\?\` path (the canonical form the launch receives) is passed in its Win32 spelling, the same
  form the probe runs. `-File` passes every argument as a literal string, but Windows PowerShell
  5.1 re-quotes `$args` when the script starts its native program and on that hop mangles an
  embedded `"` and drops an empty string, so such arguments are refused rather than forwarded
  changed.
- **Execution policy.** The switch is not scoped to one process: PowerShell records it in
  `PSExecutionPolicyPreference`, which every descendant inherits, so any PowerShell the agent
  runs as a tool gets the same policy (checked on Windows 11: a nested `powershell.exe` reported
  `RemoteSigned`). That is why the launch uses `RemoteSigned` rather than the `Bypass` Cursor's
  own `.cmd` shim passes. `RemoteSigned` still runs the vendor script, which the `irm | iex`
  installer writes without a Mark-of-the-Web (checked against the real `cursor-agent.ps1`, which
  answered `--version`; `AllSigned` refused it, so the switch does take effect), while a
  downloaded, unsigned script run by a descendant stays blocked. `Bypass` would have turned that
  check off for the whole agent tree. The accepted cost: a stricter user policy (`AllSigned`,
  `Restricted`) is relaxed to `RemoteSigned` for the agent's tree. A machine or user Group Policy
  still overrides it. The External Agents SDK's own `.ps1` fallback passes no `-ExecutionPolicy`
  at all, and so fails under the default `Restricted` policy; the runtime diverges from it on
  purpose.
- **What is preserved.** The rewrite happens inside the same request the SDK's `ProcessLauncher`
  port handed the runtime's `GuardedProcessLauncher`, so the launch check, the kill-on-close Job
  that contains PowerShell and the vendor's `node.exe`, the SDK's environment allowlist (nothing
  is added for PowerShell), and the hidden window all apply unchanged. The version probe goes
  through the same spawner.
- **Batch shims.** A `.cmd` run by a probe inherits the runtime's environment; `cmd.exe` is then
  located from the runtime's own Windows directory (`GetSystemWindowsDirectoryW`) rather than
  refused for lacking an exact `SystemRoot`. As with a `.ps1`, a verbatim `\\?\` path is passed in
  its Win32 spelling: `cmd.exe` cannot run the canonical form an agent's launch receives.

Support level: argv construction and discovery are unit-tested on every OS, and the batch probe
and batch launch have Windows tests. The PowerShell launch is not exercised in CI, because Windows PowerShell with
a piped stdout is not a reliable test fixture. It was checked by hand against a real
`cursor-agent.ps1` on Windows 11 with the SDK's allowlisted environment and piped stdio, where
`--version` answered under both `Bypass` (about 2.3 s) and `RemoteSigned`.

### TypeScript assertion replacement map

TypeScript paths are pinned to `88800868f01c611c58234c6904b5f1288b3a942b`, the last
`feat/rust-runtime` commit before this map; the TypeScript runtime has since been deleted, so
they resolve only at that commit. Vendor adapter tests (`claude-*`, `codex-*`, `cursor-*`,
`vendor-contracts`, `turn-channel` and `external-agent-jsonrpc` under
`apps/runtime/tests/unit/services/`) moved with the vendor
protocols to the SDK and are not repeated here.

`external-agent-supervisor.test.ts`:

| TypeScript case                                                                                                    | Rust counterpart                                                                                                                                                                                                                                                                                                                                | Status                                                                |
| ------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| derives the manifest target list and omits an empty registry                                                       | `the_registry_exposes_exactly_the_four_product_targets`; qualification health `targets`                                                                                                                                                                                                                                                         | covered                                                               |
| names the failing field when a method payload does not match its schema                                            | method params are schema-checked by the dispatcher before a handler runs                                                                                                                                                                                                                                                                        | covered outside the host                                              |
| rejects optional capability drift during discovery                                                                 | —                                                                                                                                                                                                                                                                                                                                               | dropped: SDK capabilities are typed, not declared                     |
| accepts an implemented capability the machine cannot serve                                                         | `cursor_missing_surface_does_not_blame_the_version`, `claude_refuses_a_mode_the_build_does_not_list`                                                                                                                                                                                                                                            | covered                                                               |
| authorizes a canonical workspace before resolving or opening an executable                                         | `an_unauthorized_workspace_is_refused_before_any_lookup_or_launch`, `a_non_canonical_workspace_is_refused_without_asking_the_authority`                                                                                                                                                                                                         | covered                                                               |
| default-denies workspace launch when no authorization policy is supplied                                           | `the_fallback_authority_denies_every_workspace`                                                                                                                                                                                                                                                                                                 | covered                                                               |
| refuses a turn workspace root the open call never authorized                                                       | `a_turn_may_narrow_its_roots_but_never_widen_them`, `every_extra_workspace_root_is_authorized_at_open`                                                                                                                                                                                                                                          | covered                                                               |
| bounds discovery when the executable lookup never settles; keeps a healthy sibling target                          | `a_stalled_probe_costs_only_its_own_target_and_is_told_to_stop`, `discovery_omits_a_failing_target_and_keeps_the_rest`                                                                                                                                                                                                                          | covered                                                               |
| aborts a pending workspace authorization through the open shutdown signal                                          | `a_stalling_hub_refuses_once_the_bound_passes`, `an_open_stopped_before_it_launched_never_reaches_the_vendor`                                                                                                                                                                                                                                   | covered                                                               |
| hands every turn the executable that open resolved                                                                 | turns run on the SDK session opened with that executable                                                                                                                                                                                                                                                                                        | not applicable                                                        |
| resolves the toolchain open carried and reuses it; leaves `PATH` untouched without one                             | `commands/toolchain.rs` tests; `open_resolves_its_toolchain_into_the_session_host_and_turns_reuse_it`                                                                                                                                                                                                                                           | covered                                                               |
| streams ordered semantic events and coalesces a retried client message id                                          | `a_turn_streams_ordered_events_and_an_approval_round_trips`, `a_repeated_client_message_id_answers_without_a_second_turn`                                                                                                                                                                                                                       | covered                                                               |
| steer: forwards, passes a rejection through, answers not-supported, refuses a closed session                       | `steering_is_answered_not_thrown_when_it_cannot_land`, `a_duplicate_steer_waiting_on_one_that_fails_in_transit_receives_its_failure`, `steering_a_session_that_is_not_open_is_refused_before_the_vendor`, `a_steer_naming_another_turn_is_refused_without_reaching_the_vendor`, `an_unstructured_steer_failure_is_returned_as_its_mapped_error` | covered                                                               |
| bounds a vendor close by the SDK's own worst case for its harness, not by one number                               | `default_limits_give_each_target_the_sdks_worst_case_close`, `every_target_gets_exactly_the_sdks_worst_case_close_for_the_same_limits`, `the_bound_moves_with_the_limits_it_is_derived_from`, `a_close_inside_the_backends_budget_plus_cleanup_is_not_reported_as_failed`                                                                       | covered                                                               |
| reports a close past its bound with the bound named; saturates an unbounded budget                                 | `a_close_past_the_backends_budget_plus_cleanup_names_the_bound_it_exceeded`, `an_unbounded_backend_budget_saturates_the_close_bound_instead_of_panicking`                                                                                                                                                                                       | covered                                                               |
| reconciles a Claude stop that could not end its child through the control, as for Codex                            | `a_claude_close_whose_kill_is_refused_is_killed_and_reaped_through_the_control`, `claude_reports_a_refused_close_the_way_codex_does`, `a_claude_stop_that_runs_out_of_time_keeps_its_timeout_cause_and_is_reconciled`, `a_supervisor_close_of_a_claude_session_reconciles_the_child_as_for_codex`                                               | covered                                                               |
| keeps compared vendor facts intact under the SDK's redaction; a later Claude close fits the bound                  | `the_vendor_facts_the_runtime_compares_pass_the_sdks_redaction_unchanged`, `a_later_claude_close_over_a_late_childs_stop_fits_inside_the_close_bound`                                                                                                                                                                                           | covered                                                               |
| ends the close timer strictly after the adapter's settle of a failed close                                         | `the_adapters_close_settle_ends_strictly_before_the_supervisors_cleanup_allowance`, `a_failed_close_that_used_the_whole_sdk_budget_reports_its_cleanup_not_the_supervisors_timer`                                                                                                                                                               | covered                                                               |
| reaps the late child of a start the hub's teardown dropped                                                         | `a_start_dropped_by_hub_teardown_has_its_late_child_reaped_and_leaves_nothing_registered`                                                                                                                                                                                                                                                       | covered                                                               |
| waits the hub a bounded time for the runtime close; a close it gave up on neither fails the reap nor stays counted | hub: `waits a bounded, shorter time for the runtime close than the runtime may take, and a shorter one still at shutdown`, `does not fail the reap, or keep the session counted, when the runtime close outlasts the hub wait`, `isUnconfirmedClose`                                                                                            | covered                                                               |
| retries an open refused at the runtime's session cap, and nothing else                                             | hub: `retries the refusal until the slot frees, then opens`, `gives up with the runtime's own refusal once the wait has passed`, `does not retry any other refusal`; runtime: `the_session_cap_counts_opening_sessions`, `the_hub_retry_window_is_the_longest_runtime_close_bound_plus_its_margins`                                             | covered                                                               |
| keeps a slow revocation close off the watcher; frees the slot of an abandoned close                                | `a_slow_revocation_close_does_not_hold_up_hub_shutdown`, `a_close_whose_owner_was_dropped_mid_close_still_releases_later_closers`                                                                                                                                                                                                               | covered                                                               |
| keeps an ACP session after the agent's own prompt error; refuses before queueing is resendable                     | `an_agents_prompt_error_ends_one_turn_and_the_next_turn_runs_on_the_same_session`, `a_prompt_refused_for_authentication_ends_the_turn_with_the_sign_in_hint_and_keeps_the_session`, `a_turn_on_a_closed_session_was_not_submitted_and_the_hub_may_resend_it`                                                                                    | covered                                                               |
| shows a vendor notice with its severity as display only; never as text or model input                              | `a_notice_keeps_its_severity_and_words_as_a_display_only_event`, `a_severity_the_sdk_has_no_arm_for_is_info_and_its_spelling_stays_off_the_wire`; `external-turn-live-vs-reload.test.ts` (a vendor notice); `replay-builder.test.ts` (an external_notice part)                                                                                  | covered                                                               |
| caps a vendor's notices at eight a turn in the relay and the hub without spending the turn's budget                | `a_flood_of_notices_reaches_the_hub_capped_and_does_not_end_the_turn`; hub: `drops notices past the cap without spending the budget that could end the turn`; shared: `forwards exactly as many notices as the hub keeps`                                                                                                                       | covered                                                               |
| bounds concurrent sessions and recovers capacity after close                                                       | `the_session_cap_counts_opening_sessions`, `closing_a_session_returns_its_capacity_to_the_next_open`                                                                                                                                                                                                                                            | covered                                                               |
| proactively cancels and closes an idle session when consent is revoked                                             | `withdrawing_consent_closes_every_live_session_for_that_reason`; qualification consent test                                                                                                                                                                                                                                                     | covered                                                               |
| keeps live sessions through an inconclusive consent read; a hung read never delays shutdown                        | `slow_consent_store_does_not_close_external_agent_sessions`, `a_hung_consent_read_does_not_hold_up_hub_shutdown`                                                                                                                                                                                                                                | covered                                                               |
| makes concurrent close calls share the same teardown barrier                                                       | `closing_a_live_session_is_idempotent_and_awaited`                                                                                                                                                                                                                                                                                              | covered                                                               |
| aborts an opening session on close and reaps its late adapter result                                               | `closing_an_opening_session_cancels_it_and_waits_for_it_to_settle`, `an_open_that_finishes_after_a_close_was_requested_is_closed_not_registered`                                                                                                                                                                                                | covered                                                               |
| surfaces a late-open reaper failure to explicit close and on shutdown                                              | `a_failed_late_cleanup_is_reported_by_the_close_that_waited_for_it`                                                                                                                                                                                                                                                                             | covered                                                               |
| bounds explicit close while a late adapter open never settles; reaps an open past its deadline                     | `an_open_bounded_by_its_deadline_tells_the_vendor_to_stop`, `a_vendor_that_opens_while_being_stopped_is_closed_not_leaked`                                                                                                                                                                                                                      | covered                                                               |
| keeps watching consent for a pending reaper; refuses to register an opening during shutdown                        | `the_consent_watcher_keeps_reading_while_a_cancelled_open_settles`, `the_hub_session_ending_shuts_every_session_down`                                                                                                                                                                                                                           | covered                                                               |
| does not emit an event delivered after consent revokes an active turn                                              | `revoking_consent_mid_turn_closes_the_session_and_refuses_its_pending_answer`                                                                                                                                                                                                                                                                   | covered                                                               |
| silences a session whose events the hub refused; publishes until the refusal                                       | `a_hub_that_stops_listening_is_diagnosed_once`, `a_refused_frame_spends_no_sequence`                                                                                                                                                                                                                                                            | covered                                                               |
| reports a silenced turn that its own deadline cancelled                                                            | `a_turn_failure_nobody_hears_is_diagnosed_with_its_message`                                                                                                                                                                                                                                                                                     | covered                                                               |
| preserves adapter-owned environment keys through managed process launch                                            | `the_child_sees_exactly_the_given_argv_cwd_and_env` (the SDK builds the allowlist)                                                                                                                                                                                                                                                              | covered                                                               |
| surfaces managed process cleanup failure from supervisor shutdown                                                  | `a_child_the_sdk_could_not_clean_up_is_reaped_before_the_failure_returns`                                                                                                                                                                                                                                                                       | covered                                                               |
| sanitizes and bounds vendor display strings before emitting them                                                   | `an_error_message_past_the_cap_is_cut_and_marked`, `an_overlong_option_label_is_cut_and_marks_the_card`, `output_renders_as_its_text_and_is_cut_at_the_detail_cap`                                                                                                                                                                              | covered                                                               |
| stops a turn before an oversized aggregate payload leaves the runtime                                              | `a_turn_past_the_persisted_budget_ends_with_its_own_error_and_is_stopped`                                                                                                                                                                                                                                                                       | covered                                                               |
| refuses an unbounded native turn id and aborts its adapter context                                                 | `an_unbounded_native_turn_id_is_refused_and_its_vendor_turn_stopped`, `an_unbounded_review_turn_id_is_refused_and_its_vendor_review_stopped`                                                                                                                                                                                                    | covered                                                               |
| turns a mid-stream adapter crash into a bounded error and cancellation                                             | `error_carries_code_message_vendor_code_request_id_and_retryable`, `a_mid_stream_adapter_crash_ends_the_turn_with_its_error_and_frees_the_session`                                                                                                                                                                                              | covered: the SDK commits the crash as the terminal and owns the child |
| refuses unknown additive and host-tool event shapes at the runtime boundary                                        | every mapped event validates against the topic schema (`map_events_tests.rs`)                                                                                                                                                                                                                                                                   | covered                                                               |
| enforces the hard turn deadline even while a stream remains active                                                 | `a_turn_past_its_hard_deadline_ends_with_its_own_error_and_frees_the_session`, `the_hard_deadline_fires_while_the_stream_never_pauses`                                                                                                                                                                                                          | covered                                                               |
| idle deadline; not idle while awaiting an approval; stops waiting once the approval expired                        | SDK `Limits::idle_timeout` and `approval_timeout`: ACP turns observe it since 0.3.0, and Codex command output, MCP progress and patch updates restart it; the runtime reports its expiry as an error (`an_idle_timeout_ends_the_turn_with_its_own_error_not_a_bare_cancel`)                                                                     | moved to the SDK                                                      |
| refuses a listing for an unauthorized workspace; passes the canonical workspace through                            | `listing_sessions_never_opens_a_conversation_and_authorizes_its_workspace`                                                                                                                                                                                                                                                                      | covered                                                               |
| refuses a target whose adapter has no listing; bounds listed text                                                  | `listing_a_target_without_session_listing_is_refused_by_name`, `native_sessions_convert_times_and_cap_at_fifty`                                                                                                                                                                                                                                 | covered                                                               |
| refuses a session that advertises nativeReview without implementing it                                             | SDK core conformance (0.3.0) fails a harness that declares native review but refuses it                                                                                                                                                                                                                                                         | moved to the SDK                                                      |
| refuses a review on a session whose open reported no nativeReview                                                  | `a_review_on_a_target_without_native_review_is_refused_before_any_reservation`                                                                                                                                                                                                                                                                  | covered                                                               |
| review streams through the turn's session, sequence, topic, receipt and slot rules                                 | `a_review_follows_the_session_sequence_topic_receipt_and_slot_rules`, `a_review_on_another_thread_is_refused_and_stopped_before_the_hub_sees_it`                                                                                                                                                                                                | covered                                                               |

`external-agent-isolation.test.ts` is ported case for case in `isolation.rs`; the fingerprint
cases pin the keyed derivation (`fingerprint_and_digest_key_are_pinned_hmacs_of_the_identity`) and
`host_secret.rs` covers the secret's lifecycle. The qualification spawns the compiled binary three
times and shows that two runtimes with different `MANGO_HOME` on one credential home report the same
`hmac-sha256:` fingerprint and the hub registry contests the two users, that a runtime on another
home reports a different one, and that the fingerprint is not the retired unkeyed hash of the
identity. It no longer recomputes a TypeScript derivation. `external-agent-process.test.ts`
maps to `launcher_tests.rs` (exact argv, cwd and env; bounded, redacted stderr; tree kill;
interrupt), except its Windows `taskkill` escalation cases, which the kill-on-close Job replaces.
`external-agent-runtime.test.ts` (a fake adapter through the real framed host) is superseded by the
compiled-runtime qualification above.
