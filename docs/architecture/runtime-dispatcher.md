# Runtime Dispatcher: Serving the Contract in Rust

[runtime-contract.md](runtime-contract.md) covers `crates/mangostudio-runtime-contract`: the
embedded catalog, the compiled schema validators, and the manifest/error/string constants. This
document covers what is built on top of it, `crates/mangostudio-runtime` — the typed dispatcher
that serves that contract over a `mango-protocol` session, its fail-closed ports, and its panic
isolation.

The crate builds on `mango_protocol::contract::Contract`, `ContractHandlers`, `Guard`, and
`ServeOptions` directly. It does not implement a second dispatcher; everything below is either a
thin wrapper around that pipeline or a port supplied by the production host.

## Known-unimplemented vs. unknown: one wire error, not two

`mango_protocol::session::dispatch`'s own no-handler branch already answers `METHOD_UNSUPPORTED`
for any method nobody registered a `Handler` for, before any schema validation runs. This crate's
`registry::Registry` relies on exactly that: it registers a `mango_protocol::contract::Handler`
only for a method implemented by this build. A method the embedded catalog declares
but this registry has not implemented is simply never registered — so it falls into the same
no-handler branch as a method no catalog anywhere has ever heard of, and answers a byte-identical
`METHOD_UNSUPPORTED`. `Registry::classify` tells the two apart, but only for this crate's own
diagnostics; no wire behaviour depends on the
distinction, and this crate never invents a second code for it.

## Result validation runs inside the audit wrapper, not through `ServeOptions`

`mango_protocol::contract::ServeOptions` has a `validate_results` flag, but `Contract::serve`'s
pipeline (`check_params` → `Guard::check` → the handler → the optional result check) runs that
check _after_ the handler has already settled. Once an audit port records a handler's outcome,
that ordering means an `outcome: ok` line could already be written before a malformed result is
ever caught — the hub would see `INTERNAL`, while the runtime's own audit trail says the call
succeeded. The retired TypeScript runtime's `result-check.ts` existed for exactly this reason: it
wrapped a handler's result check _inside_ the audit-recording wrapper
(`gateHandlers(checkResults(handlers), deps)`), not through the SDK's own post-handler option.

`crates/mangostudio-runtime::registry::Registry::implement` does the same thing: the closure it
registers checks the handler's serialised result against the method's `result` schema before it
ever records anything through its `Audit` port. The check is
`mango_protocol::contract::Contract::check_result` on the process-wide
`mangostudio_runtime::serve::runtime_contract()`, so each `result` schema is compiled once, by the
contract that serves it, and the runtime holds no validator of its own. That contract compiles
lazily: a method's `params` and `result` schemas compile on the first request that needs them, so
start-up does not pay for the methods a hub never calls. A schema that does not compile would
answer `INTERNAL` for its method, which is why the `every_schema_in_the_embedded_catalog_compiles`
unit test calls `Contract::compile_all()` and fails the build first.
`ServeOptions::validate_results` stays `false` for every call this crate makes to
`Contract::serve`.

**This crate always validates a result, in every build**, unlike the retired TypeScript runtime,
which turned the check off in `NODE_ENV === "production"` on the reasoning
that a shape the schema refuses is still better delivered to a user than turned into a 500. This
is a deliberate, permanent divergence: the check exists to catch a handler drifting from the
contract before a peer built from the same catalog in another language inherits the mistake, and a
Rust peer is exactly that other language. Turning it off here would defeat the reason this crate
embeds the schema at all.

The wire shape mirrors the TypeScript runtime's `result-check.ts` exactly: code `INTERNAL`, message
`Result of "{method}" does not match the contract at {path}: {reason}.` (or
`Result of "{method}" does not match the contract.` when the checked value produced no specific
violation — structurally unreachable through the `jsonschema` crate's own `Validator::validate`,
which always returns a violation in its `Err` case, but stated for parity with the TypeScript
source), details `{ method, path, reason }`, and `path` computed the same way: the instance-path
JSON pointer, with `/{property}` appended when the failing keyword is `required` or
`additionalProperties`, defaulting to `/` for a root violation. `result-check.ts` needed no
`additionalProperties` special case of its own because TypeBox's `instancePath` already points at
an unexpected property directly; `jsonschema`'s does not (it points at the container), so
`mango_protocol::contract::params::first_violation` appends the property itself, and
`Contract::check_result` reports that path. Getting this wrong is silent: the `external-agent.*` result schemas are closed
(`additionalProperties: false`), and a Rust struct that grows a field its schema does not declare
would otherwise report `path: "/"` instead of naming the extra field.

`reason` is rendered with `jsonschema::ValidationError::masked()`, not the validator's default
`Display`. The default embeds the offending instance in the message (`"sensitive data" is not of
type "string"`) — exactly what a handler's own result must never carry onto an `INTERNAL`
message, since a result can hold a file's contents or a shell command's output.
`Contract::check_result` masks it for that reason. `ServeOptions::validate_results` and the
`params` check keep the unmasked message, which suits `params` (a value the caller already sent
back to itself) but is not what a server holding the result wants on the wire; this crate never
turns `validate_results` on.

## Panic isolation

`mango_protocol::session::dispatch` already isolates a panicking handler at the session level —
the handler runs inside a `tokio::task::JoinSet`, so the session survives and the request settles
— but the panic payload it recovers (`panic_message`, private to that crate) is put on the wire
**verbatim and unredacted** as the `INTERNAL` message. A panic can carry a file's contents, a
token, or an absolute path.

`crates/mangostudio-runtime::panic::catch_panics` wraps a future so a panic inside it resolves as
an ordinary `Err` carrying a bounded, redacted `INTERNAL` error instead of unwinding — implemented
as a hand-rolled `Future` (`AssertUnwindSafe` plus `std::panic::catch_unwind` around each poll),
not a synchronous `catch_unwind` around building the future, since the panic happens while the
future is _running_, not while it is constructed. The wrapper stores the inner future as
`Pin<Box<F>>`, which makes the wrapper itself `Unpin` regardless of `F` — no `unsafe` code needed
to poll it.

`mango_protocol::contract::serve`'s per-request pipeline (`check_params` → `Guard::check` → the
handler → the optional result check) is one future assembled from private, unexported pieces —
there is no seam to wrap it as a whole from outside that crate. `catch_panics` is applied twice
instead: once inside `ports::authorization::AuthorizationGuard::check` (the only
`mango_protocol::contract::Guard` this crate registers), and once inside the closure
`Registry::implement` registers on `ContractHandlers`. Together the two catch points cover the
whole pipeline a request runs through.

The release profile stays unwind-compatible: nothing in this workspace sets
`[profile.*] panic = "abort"` (checked with
`grep -rn 'panic\s*=' Cargo.toml crates/*/Cargo.toml`), which `catch_unwind` requires to work at
all.

## Fail-closed ports

Three small, named traits in `mangostudio_runtime::ports`, each with one job. None is a plugin
framework, and every default refuses or does nothing — none of them ever grants a capability or
fabricates a successful outcome on its own.

- **`authorization::Authorization`** — which of a method's declared capabilities are missing.
  Adapts _into_ `mango_protocol::contract::Guard` via `AuthorizationGuard`, rather than building a
  second gate in front of it (`mango_protocol`'s `Guard` already runs after `check_params`, unlike
  the TypeScript SDK's own guard, which the TypeScript runtime's `consent-gate.ts` avoided for
  exactly that reason — the Rust seam does not have the problem the TypeScript one does). The default,
  `DenyingAuthorization`, reports every capability a method actually declares as missing, so a
  zero-capability method (`runtime.health`, `runtime.discover`, `terminal.close`) still passes even the denying
  default — mirroring `consent-gate.ts`'s own `missingCapabilities`/`consentDenial` split. The
  `DENIED` error `AuthorizationGuard` builds mirrors `consent-gate.ts`'s `consentDenial` byte for
  byte: message, and details `{ kind: "consent_denied", method, missing, slot, capability }` where
  `capability` is `missing[0]` and is omitted from the wire when nothing is missing.
- **`audit::Audit`** — records one call's outcome, after the fact. Wraps _outside_ the guard and
  outside the handler, in the same order `consent-gate.ts`'s `gateHandlers` recorded them: a denial
  is recorded before the handler ever runs (from inside `AuthorizationGuard`); `ok`/`error` is
  recorded only once the handler — and this crate's own result check — have settled (from inside
  `Registry::implement`'s wrapper). The default, `NoopAudit`, records nothing: for an audit sink
  specifically, "does nothing" is the fail-closed choice, since a sink that fabricated entries
  would be worse than one that stays silent.
  One parity gap against the TypeScript runtime, stated rather than hidden: `gateHandlers` timed
  one duration per call, from before its own consent check to after the handler returned. This
  crate cannot, since `AuthorizationGuard` and `Registry::implement`'s wrapper are two separate
  `mango_protocol` seams with no shared start time — a `denied` entry's duration measures only the
  authorization check, an `ok`/`error` entry's measures only the handler.
- **`clock::Clock`** — the current instant, for an audit entry's duration. The default,
  `SystemClock`, is `std::time::Instant::now`. A trait rather than a bare call so a future test can
  control time without sleeping.

No separate cancellation port exists. `mango_protocol::session::CallContext::cancel` already gives
every handler a `CancellationToken`; adding a second one would be exactly the kind of redundant
gate this crate's ports are designed to avoid.

## Poisoned state

`std::sync::Mutex` poisons a lock when the thread holding it panics mid-critical-section. This
crate's own ports never hold their lock across a handler's `.await` — an audit sink's critical
section is one short, panic-free push onto a log, taken before or after the handler runs, never
during it — so a handler panicking cannot leave a port's own `Mutex` mid-mutation.
`ports::audit::lock` recovers a poisoned guard anyway (`mutex.lock().unwrap_or_else(PoisonError::
into_inner)`), mirroring `mango_protocol::session::shared::lock` (private to that crate, so this is
a deliberate re-derivation): recovering avoids turning one handler's panic into a second, unrelated
panic in a port that had nothing to do with the first one. A future port whose critical section
_can_ legitimately span a handler's own work — and so can be left genuinely torn by a panic — must
not reuse this helper; it should repair the specific invariant, discard the state, or close the
affected service outright, whichever fits that port's own data.

## Capability filtering (the manifest)

The TypeScript runtime's `manifest.ts` computed the `features` map a runtime announces from
`allow` (what a machine's owner granted) intersected with a couple of environment facts (git's own
`--version` probe, which shells are on `PATH`). It had no "is this method implemented" gate at
all, because every method it declared already had a real handler.

`manifest::build_features` mirrors that allow→features formula field for field — including its
`tools` formula (an `||` over eight of the ten capability-backed features, deliberately excluding
`update` and `externalAgents`) and its unconditional `toolchain: true` (a schema fact about a
spawn method's `params`, not a capability of its own, so advertising it grants nothing on its own)
and adds an implementation gate. Every method backing a feature must be classified as
`Implemented`. For `fsRead` and `fsWrite`, those are the matching `fs.*` and `workspace.*`
methods. Snapshot and library methods also require filesystem consent, but their implementation
gates belong to `checkpoints` and `library`. They do not suppress working filesystem tools.
Other features require every catalog method carrying their capability.

The production registry is assembled in
[`transport::build_host_with_restart`](../../crates/mangostudio-runtime/src/transport/mod.rs).
It registers health, workspace, probing, filesystem/snapshots, commands (`shell.run`,
`git.exec`, `gh.exec`, `gh.mutate`), terminal, install, library reads/mutations/backups,
MCP sessions/tools/resources/prompts/elicitation, external-agent sessions/turns/discovery,
runtime update, and runtime surface discovery. The test
`build_host_implements_every_method_the_contract_declares` compares it with the method catalog.

These delivered families participate in implementation gating; a shell feature is no longer
held false waiting for terminal/install ports. Features still require the corresponding consent:
implemented does not mean granted. An empty registry advertises no capability-backed features;
only the schema fact `toolchain` remains true. Hello capabilities also announce the embedded
catalog name and version in `contracts`.

## Rules the method families keep

**Snapshots.** Capture, hash and revert take the same path locks as the `fs.*` methods. The blocking
worker owns the locks, so a caller that is dropped cannot release them while the worker runs.
`snapshot.revert` hashes the expected state first, then compiles the path policy again (consent and
containment) under the same locks, because hashing can take long enough for either to change. That
is the last point where a cancel stops it: once replay starts, every remaining operation runs. See
[What a cancelled call is allowed to do](hub-runtime.md#what-a-cancelled-call-is-allowed-to-do).

**Command launches.** `shell.run`, `git.exec`, `gh.exec` and `gh.mutate` read consent again
immediately before the process starts, after the toolchain was prepared. `ConsentSource` reads the
file every time instead of comparing size and modification time: a rewrite of equal size with its
timestamp restored must still revoke. After launch, a cancel stops the process, except for
`gh.mutate`: it runs to completion or its deadline, because GitHub may already have accepted the
change.

**Toolchain caches.** `commands/toolchain/read_cache.rs` keeps version-directory listings and NVM
alias files, each cache with at most 32 entries and 1 MiB. An entry is valid only while the path's
identity and metadata are unchanged, Unix change time included. An alias is not cached on a platform
without a change time, and failed or empty reads never are. The caches hold no consent and no child
environment.

**Library reads.** Locations resolve from the runtime's own environment. The request's `pathEnv.env`
is laid over it for that call only, and the hub sends it only to a runtime on its own machine, so a
remote runtime never inherits the hub's configured directories.
