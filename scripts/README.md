# scripts/

Bun-native automation for the monorepo. Every script runs under `bun` (no
node/tsx/ts-node) and is invoked from the repo root, usually via a `package.json`
script (`bun run <name>`).

## Layout

```
scripts/
├── dev.ts            Start dev servers (bun run dev)
├── build.ts          Build workspaces or standalone binaries (bun run build)
├── build-runtime.ts  Build the cargo mangostudio-runtime per release target (bun run build:runtime)
├── check.ts          Check orchestrator (bun run check; see full command contract below; --rust adds rustfmt, cargo shear, Clippy, rustdoc)
├── check-import-cycles.ts
│                     Cycle-only TS/JS scan, including generated and gitignored files
├── check-source-scan.ts
│                     One source scan of check in its own process (lib/source-scans.ts)
├── check-versions.ts Assert application + launcher versions agree (bun run check:versions)
├── update-node-release-schedule.ts
│                     Refresh bundled Node lifecycle and latest-patch data
├── fix.ts            Apply Bun lint and format fixes (bun run fix)
├── test.ts           Run unit/integration/e2e/coverage lanes, whole, sharded, or --changed (bun run test; --rust adds nextest and doctests)
├── run-test-workers.ts
│                     Run one test lane wide with one report: Bun's workers (API unit, root test:scripts:workers) or processes (API integration)
├── run-weighted-shard.ts
│                     Run a lane's bun test command for one CI shard by tracked weights (API integration test:coverage:integration)
├── verify.ts         check → test --coverage → build --all (bun run verify)
├── clean.ts          Remove build artifacts (bun run clean; --rust adds the cargo target directories)
├── changelog.ts      git-cliff wrapper: init/preview/release (bun run changelog)
├── changelog-separators.ts
│                     Repair historical release separators only (--check for read-only validation)
├── bench/            Hermetic performance measurement (startup.ts, runtime-handshake.ts, grep.ts, runtime-results.ts, library-walk.ts + its fixture plans)
├── ci/               Dependency-free workflow steps (gate evaluation, distribution identity, test-shard and timings merge, Rust lane relevance and qualification selection, frontend bundle report and first-load budget, PR title check against cliff.toml's commit types)
├── lib/              Shared toolkit (see below)
├── examples/         Runnable maintainer samples (dependency-free Bun scripts)
├── install/          Canonical installers (install.sh, install.ps1): staged by current release automation and embedded in the hub binary
├── qa-gate/          PR metrics collector, comment renderers + comment publisher
├── release/          Release-time packaging + publication (see below)
├── runtime-contract/ Emit + drift-check the cross-language hub/runtime artifacts (bun run contracts:emit)
└── tests/            Cross-cutting unit tests (co-located tests live beside sources)
```

`bun run check --help` and [`check.ts`](./check.ts) define the complete check contract.
The orchestrator includes workspace lint, format, import-cycle and type checks; root policy
and lockfile-dedupe checks; Knip code health; generated-contract freshness; the TypeScript
protocol lanes; and workflow static analysis. Staged/changed modes select relevant lanes.
The full Rust protocol gates run separately through `bun run protocol:check`.

## lib/ — shared toolkit

`lib/runner.ts` is a barrel re-exporting focused, single-concern modules — prefer
importing the specific module in new code:

| Module                     | Concern                                                                                                  |
| -------------------------- | -------------------------------------------------------------------------------------------------------- |
| `log.ts`                   | Leveled console output + ANSI colors                                                                     |
| `args.ts`                  | CLI argument + workspace-selection parsing                                                               |
| `git.ts`                   | Change detection (`Bun.spawnSync`), workspace mapping                                                    |
| `exec.ts`                  | `runCommand`, `captureCommand`, `mapWithConcurrency`, `archiveConcurrency`, `runParallel`, `runTask`     |
| `process-tree.ts`          | Child limit and cancellation behind `runCommand`: process groups on POSIX, a job object on Windows       |
| `summary.ts`               | Pass/fail reporting + exit handling                                                                      |
| `github-retry.ts`          | One retry policy for GitHub reads over `fetch` and `gh`, async or blocking; built-ins, safe pre-install  |
| `fs.ts`                    | Cross-platform `removePaths` (no spawned `rm`)                                                           |
| `clean-paths.ts`           | Per-workspace directories `clean` removes, read from the root manifest's `workspaces`                    |
| `fs-assert.ts`             | `assertFile`/`assertDirectory` (throw) + `fileError` (collect)                                           |
| `script-guards.ts`         | Dependency-free JSON, integer, repository and commit guards, SHA-256 digests, `toPosixPath`              |
| `config.ts`                | Workspace definitions + root lint/format path lists                                                      |
| `import-cycles.ts`         | TypeScript-resolved JS/TS graph scan shared by workspace checks and QA                                   |
| `import-cycle-command.ts`  | Builds the scanner's argv without loading the compiler                                                   |
| `source-scans.ts`          | The source scans `check` runs as separate processes, and their commands                                  |
| `source-scan-paths.ts`     | Which files each source scan enumerates from disk; the scans and their pass stamp both call it           |
| `source-scan-stamp.ts`     | Input files, facts and the shared digest behind the seven source scans' pass stamps                      |
| `file-hash-cache.ts`       | Persistent per-file SHA-256 cache (stat-validated) that the source scan digest reads through             |
| `changelog.ts`             | git-cliff arg/format logic (wrapped behind a project API)                                                |
| `npm-pack.ts`              | npm distribution manifest builders                                                                       |
| `release-version.ts`       | Canonical release version resolver + lockstep consistency check                                          |
| `prepare-release.ts`       | Two-phase lockstep version bump for release preparation                                                  |
| `host-release-platform.ts` | Release target of the machine running a script, libc included                                            |
| `runtime-build.ts`         | Cargo runtime per release target: triple map, glibc floor, prebuilt-dir resolution, staged-binary checks |
| `executable-header.ts`     | ELF / Mach-O / PE header reader: format, CPU, ELF interpreter, highest `GLIBC_` version                  |
| `test-workers.ts`          | Test-lane worker plan, weighted partition, strict verdict, JUnit merge (+ test-worker-process.ts)        |
| `test-lane-weights.ts`     | Tracked per-file weights that balance the API integration lane's workers and CI shards                   |
| `weighted-shard.ts`        | Rewrites a `--shard=i/N` lane command into the shard's weighted file list                                |
| `junit-report.ts`          | Reads Bun's JUnit XML; shared by the QA gate and the worker lanes                                        |
| `actions-lint/`            | Pinned workflow static analysis: manifest, bootstrap, tasks                                              |
| `pass-stamp.ts`            | Local "this task passed for these inputs" stamps: key, read, write, run-or-replay                        |
| `protocol-test-stamp.ts`   | Input files and facts behind the TypeScript protocol suite's pass stamp                                  |
| `crate-inputs.ts`          | Files a Rust crate reads from outside its directory (lane coverage test, stamp inputs)                   |
| `rust-workspace-lane.ts`   | Opt-in `--rust` lane: cargo commands, scoped-run selection, tool probe, clean paths, stamp inputs        |

Workspace `check:quick` scripts run cacheable Bun lint and format checks. The lint key
includes the workspace's VCS inputs, upstream workspace sources through `transit`,
and the root Bun, EditorConfig, Git ignore, TypeScript and Turbo configurations.
`bun run check` runs `check-import-cycles.ts` once per selected workspace
(`api:cycles`, `frontend:cycles`, `shared:cycles`) and the protocol lane runs it as
`protocol:cycles`. These scans run outside Turbo, so a lint cache hit never skips
them. Each workspace's `check` script still chains lint,
`check:cycles` and typecheck for a by-hand run. The cycle pass uses a
TypeScript-resolved graph scan, so formatting exclusions and `.gitignore` cannot
hide TS/JS cycles.
It checks TS, TSX, MTS, CTS, JS, JSX, MJS and CJS files, including JavaScript
dependencies reached from TypeScript roots and independent JavaScript roots.
It includes declarations and generated or gitignored source files. The scanner
skips `node_modules`, `.git`, `dist`, `coverage`, and `.turbo` at any depth.
It also skips the repository root's `.mango` and `target` directories and
`crates/mango-protocol/fuzz/target`, and `.claude/worktrees`, whose entries are other
checkouts of this repository. Source files over 4 MiB fail before parsing.
The scan resolves imports with the TypeScript compiler API and retains type-only edges.
Turbo does not run the scan: ignored files are absent from its VCS cache inputs, so
no cache entry could be valid. Dockerfiles are excluded from formatting.

Run one scan from the repository root with
`bun scripts/check-import-cycles.ts apps/api`.

Outside CI, `bun run check` replays the seven source scans (`frontend:cycles`, `api:cycles`,
`shared:cycles`, `root:cycles`, `root:node-env-branches`, `frontend:api-import-boundary`,
`root:shared-import-boundary`) from a pass stamp in `.mango/pass-stamps` when no JS, TS or JSON
file, lockfile or Bun build changed since they last passed. The summary labels such a task
`(replayed <key>)`. `bun run check --force` runs them and passes `--force` to Turbo; report
runs (`--report-file`) never replay. A run takes two digests of the scan inputs: one before the
scans start and one after the last of them ends, shared by every scan that passed. A per-file
hash cache in `.mango/pass-stamps` means unchanged files are not read again. The key and what it leaves out are in
`lib/source-scan-stamp.ts` and "Pass stamps" in
[`docs/reference/testing.md`](../docs/reference/testing.md).

### Cancelling a runner

`runCommand` is the one place a runner starts children, so it owns what happens to them.

- **Limit.** At most `MANGO_RUNNER_CONCURRENCY` (default 16) children run at once **per runner
  process**, not per run: every nested `runParallel` / `mapWithConcurrency` call in that process
  shares the pool, but a runner started as a child holds a pool of its own, so the whole tree can
  hold more. The widest fan-out today is `bun run protocol:check` with 14 tasks.
- **POSIX.** Each child leads its own process group, in a new session. On SIGINT, SIGTERM or SIGHUP
  the runner signals every child group once, waits until every group is empty (a leader that exits
  while a member keeps running does not end the wait), SIGKILLs what is still running after 5 s, and
  exits 128 + the signal. A Ctrl-C therefore reaches each process once: the terminal signals only the
  runner's group.
  - A child in a new session has no controlling terminal, so it cannot open `/dev/tty`: a command
    that asks for a credential there fails instead of prompting. Pass `stdin: 'inherit'` for one
    that must.
  - A child with `stdin: 'inherit'` stays in the terminal's foreground group so it can read the
    terminal. A Ctrl-C reaches it from the kernel and is not sent again. A SIGINT sent to the runner
    by anything else (`kill -INT`) is passed to it at once when stdin is not a terminal; on a
    terminal the child gets a second to act, then SIGTERM if it is still running, because the two
    cases cannot be told apart and a second SIGINT often means "force quit".
  - A runner started by another runner (`MANGO_RUNNER_GROUP` names the parent) leaves its
    children in the group it was given, but only while it is in a group led by a live child of the
    named runner; a stale marker is ignored and the process acts as a root runner.
- **Windows.** There are no process groups to signal. The first `runCommand` puts the runner into
  a job object that kills every member when the runner ends (Ctrl-C, `taskkill /F` and a crash
  alike). Bun's own job only holds a runner's direct children and lets theirs break away, so
  anything started through `cmd.exe` (every `.cmd` shim: `bunx`, `turbo`, `tsc`) outlived a killed
  runner before. `detached: true` leaves the job, so it is never used here, and the runner
  installs no signal handler. **This fails open:** if the job cannot be created (a parent job that
  forbids nesting) the runner prints one line to stderr and carries on without the guarantee,
  because a build should not fail over a safety net that only matters when the runner is killed.
- **Dev server.** `bun run dev` starts `bun run dev` in `apps/api` through `runCommand`, with no
  Turbo in between. With a terminal on both stdin and stdout it passes `stdin: 'inherit'`, so the
  API's first-run prompt (it needs a TTY on both ends) can ask where to store a generated auth secret;
  the server then stays in the terminal's foreground group and is supervised as a `direct` child.
  Otherwise (a pipe, CI, a redirect) it keeps the default `stdin: 'ignore'` and the dev tree gets
  its own group. Either way Ctrl-C, SIGINT, SIGTERM and SIGHUP to the runner leave no
  `bun --watch`, hub or `mangostudio-runtime` process behind. `devStdinMode` in `scripts/lib/dev.ts`
  makes the choice.
- **SIGKILL of the runner (POSIX).** SIGKILL and an OOM kill cannot be caught, so the runner
  forwards nothing. `scripts/lib/runner-guardian.ts` covers it with a guardian process, started
  before the first child the runner supervises. The guardian leads its own session, has its stdio
  detached, ignores SIGINT, SIGTERM and SIGHUP, and reads one pipe from the runner. The runner
  writes a line when it starts owning a child and another when the child has exited. End of file on
  the pipe means the runner is gone, whatever the cause: the guardian SIGTERMs every child still
  registered, waits the same 5 s a cancelled runner gives, SIGKILLs what remains and exits. After a
  normal exit nothing is registered, so the guardian ends at once and signals nothing. A runner that
  has signalled its children itself (a SIGINT, SIGTERM or SIGHUP it handled, an exit with children
  still live, the escalation to SIGKILL on a repeated signal or an unmet grace) writes a `stopping`
  line in the same breath, synchronously. On EOF the guardian then sends no second SIGTERM, since a
  tool may read a repeated SIGTERM as "force quit": it waits the grace and SIGKILLs only what is
  still running. A child registered after `stopping` is still sent SIGTERM. A nested runner starts
  none; the guardian of the runner above covers its group. The cost is one extra Bun process per
  root runner, which the runner does not wait for: about 1 ms on a `runCommand` call.
  - **Test workers.** The lane runner (`scripts/run-test-workers.ts`) starts a guardian of its
    own for the processes of its lane, which it spawns without `runCommand`. Killing the root runner already
    reached them through the lane's group. Killing the lane script alone did not: six
    root-lane workers ran on until their files finished, and with the guardian they are gone within 2 s. The
    coverage runner needs none: its lanes are not detached and stay in the group the runner above
    signals.
    A lane script started under Bun's `--no-orphans` policy loses its guardian with it, because Bun
    ends that script's children when it dies; the same policy ends the workers.
  - A group child is covered with its whole group. A `stdin: 'inherit'` child shares the
    terminal's foreground group with the shell, so the guardian signals **that pid only** and
    whatever the child started keeps running.
  - **Not covered.** A child the runner was killed in the instant before registering; a group
    whose leader had already exited (it is deregistered then); a guardian that is itself SIGKILLed.
    A guardian that cannot start, or stops answering, is reported once on stderr and the run
    carries on without it, as with the Windows job.
  - **Pid reuse.** The guardian signals only registered children. The runner deregisters a child as
    soon as it has reaped it, and once the runner is gone the guardian never probes or signals a
    child again after seeing it gone. A stranger could be hit only if the pid space wrapped inside
    one of those two windows, a few milliseconds and one 25 ms poll.
  - Windows never starts a guardian; the job object does the same work.

## Hub compiler and prepared frontend

`bun run build:binary` runs `scripts/compile-hub.ts` in a child of the running Bun: AOT,
trim with the features of `scripts/lib/hub-trim.ts` removed, ESM, external source maps and
production minification. Elysia's build plugin compiles the app's routes in the same build.
`--compiler bytecode` compiles to bytecode with the same ESM, source maps and production
minification, without Elysia's plugin, and retains all 8 cross-compilation targets.

On a Linux host a native build with `--production` (given explicitly) or `--require-aot-order`
compiles twice: once with `aotRecordOrder`, then — after `scripts/lib/aot-order.ts` has run that
binary through `scripts/lib/hub-workload.ts` and checked the file it wrote — with
`aotOrder: <file>`. A plain local, smoke or test build compiles once. With
`--aot-runtime-dir <dir>` (or `AOT_RUNTIME_DIR`; a `<dir>/<platform-id>/mangostudio-runtime[.exe]` layout
like `--runtime-dir`) the recording hub runs with that platform's runtime beside it, so the order covers
a hub with Local attached; the build fails when the runtime is missing or the hub does not launch it,
and the runtime must carry the hub's release version. The distribution build passes it on Linux legs.
The recording hub runs
supervised (`ChildSupervisor`) with an allowlisted environment (`isolatedHubEnv` in
`scripts/lib/hub-process.ts`, shared with the benchmarks), so a cancelled build leaves no hub or
home behind. The build fails or warns if Bun prints its "is not an order file" warning. The order
file lives in `.mango/aot-order/<arch>/hub.order` and is rebuilt every time (the recording binary
beside it is deleted); it is never committed, because any code change invalidates it. Its SHA-256 is
the compile receipt's `aotOrderSha256`.

Native builds use the running compiler and its runtime, without downloading a
cross-target Bun runtime. `.bun-version` pins a released Bun. Per-target compiler receipts
record the executable version, revision and SHA-256 used by each producer.

`--reuse-frontend` accepts a prepared `apps/frontend/dist/build-info.json` only
for the same clean HEAD and build mode, with `gitDirty: false`. It keeps the
original build time and regenerates absolute frontend embed paths on each host.
Without this flag, the build prepares the frontend itself.

## The runtime binary: cargo, not Bun

`bun run build --binary` compiles only the hub with Bun. The
`mangostudio-runtime[.exe]` beside it is the cargo binary from
`crates/mangostudio-runtime`, and comes from one of two places:

- `--runtime-dir <dir>` (or `RUNTIME_DIR`): a directory laid out as
  `<dir>/<platform-id>/mangostudio-runtime[.exe]`, authoritative for every
  requested target. CI fills it from `.github/workflows/runtime-build.yml`.
- Otherwise, the host's own target only, via
  `cargo build --release --locked -p mangostudio-runtime --target <triple>`.

Native compilation defaults to the running Bun's OS, architecture and libc; a foreign
`--platform` fails before frontend or runtime work, even with prebuilt runtimes.
`--compiler bytecode` explicitly enables cross-compilation and selects all 8 targets
when `--platform` is omitted. Any foreign target without a prebuilt file fails
before anything compiles, naming the file it expected. `bun run build:runtime` produces that layout:

```bash
bun run build:runtime --platform linux-arm64,linux-x64-musl --zig --out .mango/runtime-prebuilt
bun run build:binary --compiler bytecode --platform linux-arm64 --runtime-dir .mango/runtime-prebuilt
```

`--zig` links Linux targets through cargo-zigbuild (zig and cargo-zigbuild on
`PATH`): gnu at the `GLIBC_2.17` floor, musl static. `--rustup` installs each
target's standard library first. Both paths write the release version into the
staged copy after the link (`scripts/lib/runtime-stamp.ts`; it is not a compile input) —
or `dev` with `--dev`, the version a
source checkout's hub accepts — and check each binary's header —
and its `--version`, when this machine can run it — before it is staged.
Both paths also pass `--config` with a `--remap-path-prefix` that rewrites the
builder's Cargo home to `/cargo`, and reject a staged runtime that still contains
a `.cargo/registry/` path, a `/home/runner/` path or this machine's Cargo home.
`docs/reference/releasing.md` records the per-target toolchains and the floor.

### Build backups and smoke commands

Frontend bundle and metafile staging/backup paths (`.dist-backup-*` and its
siblings) are gitignored so parked outputs cannot change Turbo's frontend task hash.
The publishing transaction is described in
[Frontend Build](../docs/architecture/frontend-build.md).

`scripts/test-build.ts` awaits the supervised `captureCommand` helper for its
build, archive and installer probes. Await completion before checking output
or exit status so the event loop remains available for child supervision.
The executable smoke stages the hub and its sibling runtime outside the checkout, uses an
isolated home and database, and keeps the existing auth, embedded assets, connector and
runtime handshake checks. Authenticated application checks validate canonical chat/error
schemas, WebSocket activity, Local runtime health and chat persistence across a restart
of that same artifact and database. POSIX shutdown requires exit 0 and no owned descendants;
Windows disconnects Local and awaits its child before terminating the hub, since Windows
SIGTERM is a hard kill. Rebuilding requires a matching host platform/libc. With
`SKIP_BUILD=1`, a manifest-backed prebuilt foreign target can receive layout and
checksum checks; behavior checks are skipped when the target cannot execute here.

See [Binary Smoke](../docs/reference/testing.md#binary-smoke).

Keep each worktree's Cargo target separate; see
[Cargo targets in worktrees](../docs/reference/testing.md#cargo-targets-in-worktrees).

## actions-lint/ — workflow static analysis

`bun run check` runs three pinned binaries against the repository's automation
surface, as does CI's Check job (same script), on Linux/macOS x64/arm64 and
Windows x64:

- **actionlint** over `.github/workflows/**`, with ShellCheck applied to
  embedded `run:` scripts;
- **zizmor** over `.github/` (workflows + composite actions) in blocking
  `--persona pedantic --min-confidence high` mode (offline audits only);
- **ShellCheck** over every tracked `*.sh` file.

`lib/actions-lint/manifest.ts` pins each tool's version, per-platform release
asset, and SHA-256. `lib/actions-lint/bootstrap.ts` downloads the archive,
verifies the checksum, rejects unsafe archive entry paths, and caches the
binary under the ignored `.mango/artifacts/tools/`; nothing unverified is ever
executed, and a populated cache works offline. Scoped runs (`--staged` /
`--changed`) trigger the lane only when `.github/**`, `*.sh`, or
`scripts/lib/actions-lint/**` changed — and then always repository-wide.

Dependabot cannot bump these pins. To update a tool: bump `version`, the asset
names, and the SHA-256s in `manifest.ts` in one commit, taking checksums from
the upstream release (`actionlint_<version>_checksums.txt` for actionlint;
`sha256sum` over the downloaded archives for zizmor/ShellCheck). The unit
tests and CI cache key (`lint.yml`) follow the manifest automatically.

Suppressions policy: fix findings at the source. When a finding is truly
unavoidable, suppress it at the narrowest scope (inline
`# zizmor: ignore[rule]` / `# shellcheck disable=SCnnnn`) with rule ID and
reason — never a global ignore.

## qa-gate/ — PR QA report automation

Powers the two QA bot comments on every PR: QA metrics, and commits plus
changelog preview. Collection runs
unprivileged inside CI (`ci.yml`); publishing runs in the trusted
`pr-qa-report.yml` workflow with default-branch tooling only:

- `collect-test-metrics.ts` — emit the test fragment (suite outcome, duration,
  failure counts and error headlines, coverage summaries) in the Test workflow's
  merge job, from the JUnit reports and coverage all shards produced.
- `junit-results.ts` — parse `<testcase>` outcomes out of a JUnit report and say
  whether the report is demonstrably whole. Replaced 269 lines of runner-log
  regex.
- `results/` — fold each lane's reports and process receipts across the expected
  job set into one measurement per lane: `partial` for a lost, cut-off or
  timed-out job, `unavailable` for nothing readable, retries deduplicated by
  test identity. See `docs/reference/testing.md`.
- `../lib/shard-receipt.ts` — the watchdog, shard merger and QA reader share
  this process-receipt contract. Version 1 requires a shard identity matching
  its job directory, an integer exit code from 0 to 255, a nonnegative finite
  duration, one or two attempts and a boolean `failuresSeen`. Retained findings
  always force a nonzero exit, even after a clean retry; so does a failed
  attempt whose log the watchdog could not read. Unversioned legacy
  receipts still require identity and exit; omitted duration, attempt count and
  findings are unavailable. A missing duration makes the merged duration `null`;
  measured zero remains zero. Malformed fields invalidate either format.

- `../lib/test-workers.ts` — its inventory includes the ordinary ignored and
  untracked tests Bun runs, and skips dot directories and `node_modules`.
  Turbo's default inputs include untracked files but omit ignored files, so
  cached root tasks name `scripts/**` and cached workspace unit tasks name
  `tests/unit/**` explicitly. The inventory fixture reproduces a cached pass after an ignored
  test starts failing and verifies that the explicit input invalidates it.
- `policy/` — the verdict as a pure function (`pass` / `fail` / `incomplete`)
  with a truth-table test; `render/verdict.ts` only words it.
- `unhandled-errors.ts` — the one signal JUnit cannot carry, for either runner:
  Vitest's reporter never receives the run's unhandled errors, and Bun's
  between-tests block never reaches its report either. Each shard extracts both
  from its own log. A missing log exits 1 naming the path; the merge treats a
  missing, empty or malformed report as an unknown count, never zero.
- `merge-lcov-shards.ts` — merge per-shard Bun LCOV. Not a concatenation and not
  a union; see `docs/reference/testing.md` for why the naive merge reports a
  coverage regression that did not happen. Order-independent, and it fails
  naming the shard when a report is missing, empty or truncated.
- `../ci/merge-timings-shards.ts` — reassemble the per-shard `--timings` slices
  that balance the next run's split, and fail the run if two shards claimed the
  same file. That is the observable symptom of shards reading different timings,
  which means they did not cover the suite between them while all exiting 0.
- `collect/circular.ts` — count import cycles across the discovered JS
  workspaces and `scripts/`, using the same independent TS/JS scope and command
  as required workspace checks, including type-only and self imports. A complete
  JSON scan returns zero directly when clean. For cycles, the text reporter
  supplies closed paths that are matched to every JSON diagnostic, split at
  repeated files and deduplicated by rotation. This counts reported cycles,
  not individual imports; overlapping graphs can differ from the former
  madge DFS count. Skipped files, truncated output, other errors or a reporter
  format change make the metric unavailable.
- `collect.ts` + `collect/*` — discover the repository's components and merge
  the test fragment with per-component static LoC, coverage and type-check
  results plus bundle, dependency, duplication, and tooling metrics into the v4
  `qa-metrics` envelope (`metrics-envelope.ts`), uploaded for PR heads and main
  baselines. In CI, bundle stats measure the frontend `dist` artifact from the
  Build job (`QA_FRONTEND_DIST`); local runs build the frontend when that env
  var is unset. Provenance (`sourceSha`, producer, run id and attempt) comes from
  `GITHUB_SHA`, `GITHUB_RUN_ID` and `GITHUB_RUN_ATTEMPT`; a local run gets
  placeholder run identity, a CI run with a missing value fails.
  - `collect/registry.ts` — the component registry: `package.json` workspaces,
    `Cargo.toml` `[workspace].members` (parsed, not `cargo metadata`: the
    pinned `rust-toolchain.toml` makes a rustup-proxied cargo download a
    toolchain in a Bun-only lane) and the `scripts/` mapping. Ownership is
    longest-root-prefix, so nested roots count once (the excluded
    `crates/mango-protocol/fuzz` workspace belongs to `mango-protocol`). A tracked
    file no component owns, and is not in `NON_COMPONENT_DIRECTORIES`, fails
    integrity: a new top-level directory is an error to fix, never files dropped
    from the totals.
  - `rust-coverage/*` — per-crate Rust coverage from the CI Rust coverage job's
    artifact (`--rust-coverage <dir>`: the `cargo llvm-cov` export plus a receipt
    naming the commit and the test exit code). `inputs.ts` decides the state
    before reading anything (`QA_RUST_RELEVANT` false is `unsupported`, a due job
    that delivered nothing is `unavailable`); `resolve.ts` attributes each file to
    the crate whose root owns it. A crate with no profile data or 0 executed
    lines is `unavailable`, a non-zero test exit is `partial`, another commit is
    `stale`; none is ever a zero.
  - `collect/loc.ts` — static LoC per component and class (production, test,
    generated, fixture, config, docs). An unreadable file makes the component
    `partial` with the path as the reason; it never lowers a total silently.
- `model/*` — the schema-first v4 model (TypeBox, types derived with `Static<>`).
  Every measurement is a `Measurement<T>` in one of five explicit states:
  `measured`, `partial` (lower bound plus reasons), `stale`, `unavailable` and
  `unsupported` (no value: never a zero, never a success). A zero denominator is
  `pct: null` (n/a). Future PRs extend `Component` with more measurements
  (per-file function coverage).
- `metrics-envelope.ts` — schema version, parse/validate for untrusted artifacts
  (size cap, shape, consistency, repository/SHA/PR match) and the serializer the
  collector emits through. An envelope of another schema version (v3 and older
  are historical) throws `IncomparableEnvelopeError`: it is never read and never
  produces a delta.
- `load-metrics.ts` — loads one artifact for the renderer; a v3 baseline reads as
  incomparable rather than as an unavailable baseline.
- `render-report.ts` + `report-document.ts` + `render/*` + `commit-log.ts` —
  render the two comments (`--part metrics|commits`, one process each so a
  failure in one never blocks the other): the QA comparison (verdict headline,
  summary deltas, collapsed metric tables), and the commit summary plus
  changelog preview (each list expanded up to 5 items, folded above).
- `publish/report-pipeline.mjs` — trusted-side input resolution (open-PR
  lookup by exact head SHA, size-capped artifact downloads, exact-base
  baseline run lookup keyed by the base SHA the head envelope recorded at CI
  time, accepting any completed non-cancelled main run). Plain ESM so
  `actions/github-script` imports it.
- `publish/metrics-archive.mjs` — bounded in-memory reads of a qa-metrics
  archive: the head's recorded `baseSha` (only a 40-hex SHA is accepted) and
  whether a main baseline is complete (schema v4, exact SHA, every metric
  `measured` or `unsupported`; an `unavailable`, `partial` or `stale` metric makes
  it partial). Another schema version is reported as incomparable, not as a
  missing baseline. Anything else makes the baseline unavailable.
- `publish/managed-comments.mjs` — publisher that updates each comment in
  place by its own marker (update-or-create), removes duplicates per marker,
  deletes legacy comments (the retired combined report included) only after
  both replacements are written, and skips publishing when the PR head has
  moved on.

### Check result report

CI Check runs once with `--all --ci-report --report-file <path> --report-id <UUID>`.
That mode captures each discovered TypeScript component's diagnostics directly,
replacing the corresponding Turbo typechecks while retaining lint, cycles and
all other checks. Its `mangostudio.ci-check-evidence` version 1 envelope contains
the local Check result and per-component completed or unavailable diagnostics.
Repository, checkout SHA, Actions run, producing attempt and caller invocation
bind it to the QA consumer. Each invocation uploads its own immutable artifact;
QA can reuse a successful earlier attempt during a partial workflow rerun.

QA awaits Check and consumes this artifact without executing Check or its own
TypeScript checks. Missing, interrupted, invalid or mismatched evidence makes
the affected metrics unavailable. Other QA metrics continue independently.
A checker crash without diagnostics is unavailable rather than zero errors.

Local `bun run check --all --report-file <path> --report-id <UUID>` retains the
local report below. Local QA still executes Check and component TypeScript
collectors when it is outside GitHub Actions.

The document's `kind` is `mangostudio.check-result` and `schemaVersion` is `1`.
`invocationId` identifies the caller; `args` records its exact Check arguments
with the two report flags removed. `plannedTasks` lists ordered labels, and
`tasks` records each label exactly once. An `executed` task has `exitCode` and
`durationMs`; an `unavailable` task has a `reason` because setup or execution
could not finish. The top-level `state` is `completed` or `unavailable`,
`exitCode` records Check's command exit, and `error` is a setup reason
or null. A completed report with any failed task requires exit 1; unavailable
evidence requires a nonzero exit, including cancellation's signal status.
An empty completed result is valid only for a scoped invocation with
no changed or staged files.

Check writes a pending unavailable report before executing tasks and atomically
updates it as tasks finish. Cancellation can therefore retain finished labels
alongside unfinished ones, with the signal exit recorded when the exit handler
can run. A hard kill leaves pending evidence whose provisional exit cannot match
a successful subprocess. An intermediate snapshot that cannot be written is
logged and leaves the previous one in place; it never relabels a task. The
setup, pre-run and final writes still fail Check when they cannot be written.
The validator in `../lib/check-result.ts` rejects unexpected fields, mismatched
identity/arguments/exit, missing or duplicate tasks, contradictory success, and
payloads over 128 KiB. Missing, truncated, invalid or unavailable reports make
QA tooling explicitly unavailable, never zero errors or a passing check. Human
logs are not used as report evidence.

## release/ — release-time packaging + publication

Run by `.github/workflows/release.yml`; each is also runnable locally:

| Script                     | Concern                                                                                                                                                                    |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `prepare-release.ts`       | Stage a release: lockstep bump + changelog + self-check (`bun run release:prepare`)                                                                                        |
| `archive-assets.ts`        | Assemble `release-assets/` (platform archives, installers, `SHA256SUMS`)                                                                                                   |
| `bundle-distribution.ts`   | Create content-addressed scoped (checksums, assets, npm) and per-target distribution bundles                                                                               |
| `distribution-manifest.ts` | Record and verify distribution identity, runtime profile, file sizes, and SHA-256 checksums                                                                                |
| `extract-distribution.ts`  | Reject unsafe bundle paths, then extract a downloaded distribution                                                                                                         |
| `extract-target.ts`        | Safely materialize `.mango/out/<target>` from a verified target archive                                                                                                    |
| `stage-docker-ctx.ts`      | Stage Linux glibc/musl binaries into `docker-ctx/` for Docker Buildx                                                                                                       |
| `pack-npm.ts`              | Stage `.mango/out/<arch>` binaries into the npm distribution                                                                                                               |
| `publish-npm.ts`           | Idempotent npm publication with retry + required provenance policy (`--tag`, `--provenance-policy`)                                                                        |
| `verify-checksum.ts`       | Check one downloaded asset against `SHA256SUMS`                                                                                                                            |
| `template-renderer.ts`     | Shared renderer: fill `{{VERSION}}`/`{{SHA_*}}` from `SHA256SUMS`                                                                                                          |
| `update-homebrew.ts`       | Render `Formula/mangostudio.rb` from `SHA256SUMS` + `templates/`                                                                                                           |
| `update-scoop.ts`          | Render `bucket/mangostudio.json` from `SHA256SUMS` + `templates/`                                                                                                          |
| `push-dist-repo.ts`        | Push changed files into an external dist repo (tap/bucket), idempotently                                                                                                   |
| `publish-summary.sh`       | Render a per-channel ✅/❌ publish table into the GitHub step summary                                                                                                      |
| `retry.sh`                 | `retry_command` helper sourced by workflow shell steps                                                                                                                     |
| `publish-release.sh`       | `publish_release` helper: one `gh release create` (draft → upload → publish); never edits or uploads onto an already-published release, since immutable releases forbid it |
| `prune-canary-releases.ts` | Delete old per-commit canary pre-releases and their tags, keeping the newest few (`--keep`, default 14), plus every leftover canary draft                                  |

## examples/ — maintainer samples

Runnable Bun scripts for manual verification (no extra dependencies):

| Script                  | Purpose                                                           |
| ----------------------- | ----------------------------------------------------------------- |
| `external-api-smoke.ts` | Probe `/api/health` and an authenticated GET with `MANGO_API_KEY` |

```bash
MANGO_API_KEY='mango_…' bun run scripts/examples/external-api-smoke.ts http://localhost:3001
```

## bench/ — hermetic performance measurement

| Script                       | Purpose                                                                                                                                                   |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `startup.ts`                 | Median process-start → first healthy `GET /api/health` of a binary                                                                                        |
| `hub-footprint.ts`           | Compiled hubs side by side: binary size, start → first healthy `/api/health`, idle and post-workload RSS (Linux `/proc`)                                  |
| `runtime-handshake.ts`       | Runtime child over stdio: process start → `hello` → first request, min/median/p95/max                                                                     |
| `grep.ts`                    | Runtime `fs.grep` over stdio: 1/100/1000 small files, a large file, peak RSS, cancel                                                                      |
| `fs-walk.ts`                 | Runtime `fs.glob` and `fs.grep` over one tree, with and without a path policy (capability walk against ambient walk)                                      |
| `runtime-results.ts`         | Runtime `fs.list-directory` and `fs.read-file` over stdio, and start → first answer; peak RSS, answer digest compared across binaries                     |
| `runtime-requests.ts`        | Runtime `fs.glob` and small-request and large-params round trips over one session; paired median delta and pairs won                                      |
| `line-decoder.ts`            | Protocol NDJSON `LineDecoder`: ns per byte for large records in small pieces and for many short records, peak RSS                                         |
| `rust-test-inventory.ts`     | Rust test inventory (libtest or nextest) by logical identity; diff two, total a log                                                                       |
| `external-agent-boundary.ts` | Actual receipt hashing, admitted request ownership and event mapping; alternating Base/Head processes, raw timings and peak RSS                           |
| `checkpoint-writes.ts`       | Hub streaming turns against a fake provider: bytes written to the SQLite main and WAL files, commits, fsyncs, CPU, peak RSS                               |
| `api-json-compression.ts`    | Hub JSON responses: raw/gzip/zstd/Brotli sizes and compress time, break-even link speed, hub CPU and latency by peer address                              |
| `stream-reducer.ts`          | Frontend stream reducer and transcript-cache patch for 500/2,000/8,000 chunks of text, reasoning and subagent text: time, growth, heap, identity          |
| `markdown-stream.ts`         | Chat markdown renderer per streamed chunk (200/2,000 chunks of a long mixed answer): whole parse versus incremental lex and render, lex/render/scan split |

The benchmarks take any runtime binary, and they default to the newest of `target/release`,
`target/release-fast` and `target/debug`. For an A/B on one machine, build with
`cargo build --profile release-fast -p mangostudio-runtime --locked` instead of `--release`:
`[profile.release-fast]` in the root `Cargo.toml` inherits the shipping profile (including its
per-package `opt-level = "s"` overrides) with thin LTO and 16 codegen units. On linux-x64 the
runtime builds in 140 s of wall time against 446 s for `--release` (1.5x the CPU time, so a
4-core machine gains little). Against the shipping binary over interleaved runs, the `hello`
median is 1-2 ms (2-5%) higher and the `grep.ts` medians are 0-6% higher on the 1000-file and
large-file scenarios, so for those use it to find effects larger than about 10%. The small
`grep.ts` scenarios differ more in relative terms: `files-1` +0.1 to +0.4 ms (up to +27% of
1.5 ms) and `files-100` +1 to +2.3 ms (+6% to +14%). Measure those, a size, a peak RSS (the fast
binary is 31% larger and its scan peaks 5 MiB higher), any smaller difference, and any number
that goes into `docs/reference/tooling.md` with `--release`. With no binary argument, both
scripts pick the most recently modified build among `target/release`, `target/release-fast`
and `target/debug`, so a later debug build silently becomes the default: pass the binary
explicitly for A/B runs. The chosen path and profile are printed at the start and recorded in
the JSON (`grep.ts` per binary as `buildProfile`, the handshake as `build`). A `release-fast`
binary is never packaged or published: the release scripts and workflows only build
`--release`, and `scripts/tests/release-fast-profile.unit.test.ts` fails when any non-test file
outside `scripts/bench/` names the profile.

`external-agent-boundary.ts` runs ignored Rust libtests, so benchmarks are not part of the normal
test gate. Build each revision's libtest with `cargo test -p mangostudio-runtime-cold --lib
--release --locked --no-run --message-format=json` and `MANGOSTUDIO_BENCH_SOURCE_SHA` set to that
revision's full commit SHA. Set `CARGO_PROFILE_RELEASE_LTO=false` and
`CARGO_PROFILE_RELEASE_CODEGEN_UNITS=16` identically on both builds. This keeps optimization at
level 3 without optimizing the entire test suite under the shipped binary's fat LTO settings.
Cargo's `compiler-artifact.executable` identifies the binary. Then:

```bash
bun scripts/bench/external-agent-boundary.ts --base-binary /path/base-libtest \
  --head-binary /path/head-libtest --base-sha BASE_FULL_SHA --head-sha HEAD_FULL_SHA \
  --samples 30 --profile 'release, opt-level=3, lto=false, codegen-units=16' \
  --output boundary-receipt.json
```

Base and Head are told apart by which binary produced a sample, not by SHA, so two builds of one
commit (a profile, flag or allocator experiment) pass the same SHA to both flags and still compare
as two sides.

The receipt binds binary hashes and lockfile hashes to both revisions. Fixtures are built before
timing. Linux RSS is the fresh process high-water mark, including those untimed fixtures; unsupported
memory measurements stay null. These are function measurements, not vendor throughput or chat latency.
Keep the same instrumentation on both revisions and stop competing builds during timing.

```bash
bun run scripts/bench/startup.ts .mango/out/linux-x64/mangostudio --runs 10
bun run scripts/bench/startup.ts .mango/out/linux-x64/mangostudio --warm
```

The startup benchmark gives each run a temp `HOME`, database, uploads, and images directory, so the
developer's real `~/.mango` is never read or written. Cold (default) measures a
first run with every migration applying; `--warm` retains its labeled migration warmup and measures the restart cost — the only mode where framework and
module-load time are visible rather than buried under migration work.

Compare two binaries by building both and running the same command against
each; a startup claim is only worth as much as its median and spread.

`hub-footprint.ts` starts each `label=binary` once per round in rotated order, each in a fresh
isolated home, and reads `VmRSS`, `RssAnon`, `RssFile`, `RssShmem` and `VmHWM` from
`/proc/<pid>/status`. `--idle-seconds` waits before the idle read; `--workload` signs in, lists
chats and fetches the page and its largest script as br, gzip and identity, then reads memory
after a 3 s settle. It also saves the CPU time (`utime` plus `stime` from `/proc/<pid>/stat`, 10 ms
ticks) the hub had used at its first healthy answer and the CPU it used over the idle wait. A
`mangostudio-runtime` sitting beside a binary is launched by that hub, as in an installed layout.
Keep both binaries on one filesystem (an executable on tmpfs counts as
`RssShmem`) and run it while the host is quiet: the load average is saved per row.

```bash
bun run scripts/bench/hub-footprint.ts --rounds 10 --idle-seconds 10 --workload \
  base=../base/.mango/out/linux-x64/mangostudio head=.mango/out/linux-x64/mangostudio
```

`runtime-handshake.ts` spawns `mangostudio-runtime --stdio` through the protocol SDK's
launcher, exchanges `hello` as the hub does and asks for `runtime.health`, with a fresh
`MANGO_HOME`, `HOME` and `USERPROFILE` per run. It defaults to the newest `target/` build; `--fresh-copy` runs a new
copy of the binary each time, including the copy in the stated page-cache conditions. The numbers it produced are recorded under "Runtime startup budgets" in
`docs/reference/tooling.md`.

```bash
bun run scripts/bench/runtime-handshake.ts target/release/mangostudio-runtime --runs 30
bun run scripts/bench/runtime-handshake.ts target/release/mangostudio-runtime --fresh-copy
```

Both startup scripts require POSIX process groups. They reject native Windows before launching
benchmark children because the benchmark adapter does not provide Windows Job containment. This
admission change does not requalify historical Windows observations.

Cleanup tracks observed native birth identities and the private process group. A failed census,
unconfirmed exit, held output pipe or surviving observed child fails the attempt and retains its
home. Resource errors, missing terminal evidence or remaining resource identities also prevent home
removal when the separate native scope is empty. Missing pre-readiness samples alone remain a cost
failure when successful terminal evidence proves no identities remain. These observations do not
prove containment of previously unseen descendants that detach into
another session. Untimed runtime version identification uses observation barriers and bounded
cancellation; failed setup is retained separately from measured samples. Resource initialization,
readiness observations and output settlement also have explicit bounds. Existing readiness events
and measurement deadlines remain unchanged.

Both startup scripts accept `--warmups`, `--output` and Linux `--resources`. Receipts retain
warmups and failures, binary hashes and checkout identity. `--output` enables synced per-attempt JSONL events and atomic checkpoints; `--journal` selects a separate event path. The study driver enables both so an outer timeout preserves earlier samples. Resource observations distinguish sampled
process-tree RSS/CPU from single-process peak RSS and preserve unavailable data as null. HTTP startup
also matches the isolated child state before accepting readiness. Run under a process supervisor when
qualifying cleanup for a complete study.

`rust-costs.ts` prints a fixed baseline schedule by default. `--execute --out <fresh-directory>` runs
three empty-target releases per Rust artifact, ten no-op runtime builds and ten version-restamp builds,
with eight jobs and the unchanged shipping profile. `--attribution` qualifies symbol attribution by
matching code-section hashes. `--startup-hub <compiled-hub>` adds the three startup modes using two
warmups and twenty measured attempts each. The driver retains raw failed attempts and checks allocated
disk use between attempts. Run on an idle host after building and qualifying the harness; see
[`runtime-metrics.md`](../docs/reference/runtime-metrics.md#requalifying-the-current-baseline) for
cache, disk, resource and artifact-source limits. These are repeated baseline workloads; the driver
selects no optimization candidate. Executable batches reject inherited compiler/profile/cache/output
selectors and seal ancestor/Cargo-home configuration slots. `RUSTC_BOOTSTRAP` and `RUSTC_STAGE` must be
unset; empty values are also rejected. Unsupported includes and external build
configuration are refused; receipts contain paths and hashes rather than configuration values.

`grep.ts` drives `fs.grep` on the real runtime binary, one fresh child (and `MANGO_HOME`) per
sample so peak RSS (`VmHWM`, Linux) belongs to that scenario alone. Each sample times only the
request. `cancel` aborts a catastrophic match after 200 ms and reports the abort-to-answer
latency. Run the same command on a base and a head binary on a quiet machine to compare them:
several binaries rotate their run order (ABBA for two, so each leads equally often), and every sample records
its match count and the runtime's `truncated` flag, because a time near 2,100 ms with `truncated`
is a file that spent its 2 s budget, not a scan time. `--pattern` and `--ignore-case` change the
pattern (the default has one required literal, which the runtime's literal prefilter uses).

```bash
bun run scripts/bench/grep.ts target/release/mangostudio-runtime --runs 15
bun run scripts/bench/grep.ts <binary> --scenario files-1000,cancel --json
bun run scripts/bench/grep.ts base=<old> head=<new> --scenario large-file --large-mib 64 --runs 10
bun run scripts/bench/grep.ts <binary> --scenario large-file --pattern '(\d+)-NEEDLE$' --ignore-case
```

`fs-walk.ts` times `fs.glob` (`**/*.ts`) and `fs.grep` (a literal, `glob: "**/*.ts"`) over one tree,
each with and without a path policy, which is the ratio a restricted chat pays for the capability walk.
The tree is generated (`--dirs` directories of `--files-per-dir` files, every fifth a `.ts` file) or
named with `--tree`. Like `grep.ts` it spawns one fresh child per sample and rotates the run order
of several binaries; the page cache is shared, so keep `--warmup` above zero. `--case` runs one of
`glob-ambient`, `glob-restricted`, `grep-ambient`, `grep-restricted`.

```bash
bun run scripts/bench/fs-walk.ts base=<old> head=<new> --runs 25 --warmup 3
bun run scripts/bench/fs-walk.ts <binary> --tree "$PWD" --case glob-restricted --json
```

`runtime-results.ts` measures the calls whose answer is large: `fs.list-directory` over `--entries`
files, `fs.read-file` of a `--read-mib` text file, and `hello` (child start to the first
`runtime.health` answer). Like `grep.ts` it uses one fresh child per sample, rotates the run order
of several binaries and reports peak RSS. It also hashes each answer as the client parsed it and
stops when two binaries disagree, so a speed comparison never spans different results. Pin the CPU
for a quiet comparison.

```bash
taskset -c 4,5 bun run scripts/bench/runtime-results.ts base=<old> head=<new> --runs 31 --warmup 2
bun run scripts/bench/runtime-results.ts <binary> --scenario list-directory --entries 50000 --json
```

`line-decoder.ts` loads `LineDecoder` from the `ndjson.ts` path it is given, so a base checkout and
a head checkout run the same scenarios. Each scenario runs in a fresh `bun` child (one warm-up, then
`--runs` timed passes) and prints one JSON line with min/median/p95/max per byte and the child's
peak RSS. A pass checks the frame count, so a decoder that drops records fails rather than winning.

```bash
git worktree add --detach ../base origin/main && (cd ../base && bun install --frozen-lockfile)
bun run scripts/bench/line-decoder.ts ../base/packages/protocol/src/codec/ndjson.ts --runs 7
bun run scripts/bench/line-decoder.ts packages/protocol/src/codec/ndjson.ts --runs 7
```

`checkpoint-writes.ts` starts a real hub under a throwaway home and streams fixed answers from a fake
OpenAI-compatible provider (16K and 64K characters at 1 ms and 20 ms chunk pacing, and a turn of 20
tool calls with 65 KB results). It reports the bytes the hub wrote to the SQLite main and `-wal`
files, WAL commits and fsyncs (`--counts` runs a second pass under `strace`; these are exact and
do not depend on host load), plus hub CPU and peak RSS. The hub refuses loopback provider addresses,
so the fake provider listens on a global IPv6 address of the host. Compare revisions by pointing
`--hub-dir` at each checkout; with a 1-minute load average above about 6, trust the byte and commit
counts over CPU.

Its `external-*` scenarios replay an external agent's turn through the checkout's transcript writer
in a fresh child (`external-turn-replay.ts`), with no hub, provider or runtime: 40, 150 and 230 tool
activities, the last just under the 2 MiB payload limit, and 150 from a vendor that withholds its
reasoning. They report the bytes written (`wchar`, exact) and how long checkpoints blocked the event
loop, in total and at worst. `--counts` and `--hub-binary` do not apply to them.

```bash
bun run scripts/bench/checkpoint-writes.ts --runs 3 --counts
bun run scripts/bench/checkpoint-writes.ts --scenario external-tools-150,external-withheld-150
bun run scripts/bench/checkpoint-writes.ts --hub-dir ../base-checkout --scenario tools-20x65k --json
```

`stream-reducer.ts` runs the real `reduceTextGenerationStreamChunk` and the transcript-cache patch
in-process for streams of 500, 2,000 and 8,000 chunks of 40 characters (`text`, `thinking`,
`subagent_text`) above a settled history. It prints total time, the mean per-chunk cost of the first
and last 50 chunks (growth), the heap the finished state keeps, and how many objects change identity
on one more chunk (cache, pages, live row, its parts, sibling rows). `--frontend-dir` points at a
checkout's `apps/frontend`, so a base and a head checkout run the same scenarios; a checkout without
`message-cache-patch.ts` is measured with the updater that preceded it. It measures the reducer and
the store write, not React: rendering a chunk costs far more (see the markdown parse of the whole
text per chunk).

```bash
bun run scripts/bench/stream-reducer.ts --runs 7 --history 200
bun run scripts/bench/stream-reducer.ts --frontend-dir ../base/apps/frontend --kind text --json
```

`markdown-stream.ts` measures the work the chat's markdown renderer does per streamed chunk
(everything but the DOM step): the whole-text parse plus the second lex for the fence languages that
the renderer ran before it was incremental, against `IncrementalLexer` and `IncrementalBlockRenderer`,
over one long mixed answer cut into 200 and 2,000 chunks. It prints total, median, p95, worst and
the mean of the first and last 50 chunks, and splits the whole strategy into lexing, rendering the
tokens and the language scan. Each pass checks the incremental output against a whole parse, so a
faster wrong answer exits with an error instead of a number.

```bash
bun run scripts/bench/markdown-stream.ts --runs 3 --chunks 200,2000 --chars 120000
```

`api-json-compression.ts` seeds a throwaway hub with a realistic transcript (tool results are slices
of this repository's sources) and a chat list. `sizes` reports raw and compressed bytes and compress
time per endpoint plus the link speed below which compressing wins; `serve` measures hub CPU and
latency per request over loopback and over the host's own LAN address (a real non-loopback peer), with
and without `Accept-Encoding: gzip`. The hub's rate limiter allows 600 requests a minute per address,
so keep `--runs` x `--requests` x 2 below that. Brotli is a size reference only (`node:zlib`, never in the
hub).

```bash
bun run scripts/bench/api-json-compression.ts sizes --runs 30
bun run scripts/bench/api-json-compression.ts serve --runs 9 --requests 20 --hub-dir ../base-checkout
```

`rust-test-inventory.ts` proves a Rust test-target consolidation or a runner change lost no case:
`capture` (libtest) and `capture-nextest` write every case keyed `<package>/<kind>/<binary>::<test>`,
folding the modules of a consolidated `tests/it/main.rs` back under their former binary names, and
`compare` exits 1 on a missing, added, or re-flagged (`#[ignore]`) case. `summarize` totals a
libtest log's `test result:` lines. Cargo Shim's workspace job runs `capture`, `capture-nextest` and
`compare` on every OS, so the nextest gate cannot list fewer cases than `cargo test` does.

```bash
bun run scripts/bench/rust-test-inventory.ts capture before.json
bun run scripts/bench/rust-test-inventory.ts compare before.json after.json
```

## runtime-contract/ — the boundary as files

A runtime that is not a TypeScript module still has to be fully described by files the hub owns.
Six of them are generated from `RUNTIME_CONTRACT` and committed under
`apps/shared/src/runtime-contract/generated/`.

```bash
bun run contracts:emit    # regenerate
bun run contracts:check   # diff instead of writing (what `bun run check` runs)
```

| Artifact                     | What it describes                                                            |
| ---------------------------- | ---------------------------------------------------------------------------- |
| `catalog.json`               | Every method, its params/result schemas, capabilities, events and manifest   |
| `runtime-home.schema.json`   | `runtime.json`, `credentials.json`, one line of `audit.log`                  |
| `manifest.schema.json`       | `hello.capabilities`, plus the hub identity announced back                   |
| `health.schema.json`         | `health --json` and the `runtime.health` result                              |
| `install-output.schema.json` | One frame of an install run's output stream                                  |
| `strings.json`               | What nothing derives: stderr signature, exit code, token prefix, slot layout |

It needs no third-party binary and no network, so it runs
inside `bun run check` rather than in a workflow of its own — including on a scoped `--staged` run,
because a method's schemas reach most of `apps/shared/src` and an edit two modules away can leave
the catalog stale.

`catalog.json` is validated against the protocol's published
[`catalog.json`](https://mangostudio.dev/protocol/schema/1/catalog.json) on every run of either
mode, with ajv: a wrong catalog is byte-stable too, so a diff check alone would never see it.
Nothing under `generated/` is formatted; see `bunfig.toml` for the current exclusions.

## Conventions

- **Bun-native.** Use `Bun.spawn`/`Bun.spawnSync`/`Bun.file`/`node:fs` over shelling
  out. Pass command arguments as arrays, never interpolated shell strings.
- **Short, single-concern files.** Split anything large by responsibility, as
  `qa-gate/collect/*` and `qa-gate/render/*` do.
- **Every helper gets a test.** Put cross-cutting tests in `tests/`; tests that pin
  one module may sit beside it (`*.unit.test.ts`). All are picked up by `bun test scripts`.
- **Workflow tests read blocks, not files.** A test that names a job or step asserts
  against that block, through `tests/support/workflow-blocks.ts` (`extractJobBlock`,
  `extractStepBlock`, `extractStepBlocksUsing`, `extractOnBlock`, `extractTopLevelBlock`).
  A positive `toContain` over the whole file passes when the text sits in any other job,
  step or comment. Absence assertions (`not.toContain`) may stay whole-file, and a
  `toMatch` anchored at column zero (`/^permissions: \{\}$/m`) can only match a top-level
  key. `workflow-hygiene.unit.test.ts` scans the workflow policy tests for the rest; when
  a workflow-wide fact is the point (a count, a single-step composite), put
  `// whole-file: <reason>` on the line above.
- **Guard untrusted JSON with `lib/script-guards.ts`**, not a private `object()`/`positive()` copy:
  its failures name the label, the expected shape and the received value. It imports only
  Node built-ins, so the `changes` jobs and `lib/rust-lanes.ts` can load it before `bun install`.
- **Wrap third-party tools** behind a project-owned module (see `lib/changelog.ts`
  around git-cliff) so the integration is testable and swappable.

## Code health scan

`bun run check` runs both Knip passes as blocking repository-wide tasks. Run
`bun run code-health` for the unused code and dependency report, or
`bun run code-health:production` to check dependency placement in shipped workspaces.
Register runtime-loaded files as narrow workspace entries in `knip.json`; dependency
ignores require execution evidence documented in `docs/reference/testing.md`.
Knip never reports an explicit entry as unused, so `tests/knip-entry-references.unit.test.ts`
fails for a file named under `scripts/ci` or `scripts/release` that no workflow, composite action,
`package.json` script, doc or other script references.

A local `bun run check` passes Knip `--cache`, with a directory per pass under
`.mango/knip-cache/<generation>/`: 5.3 s to 1.8 s per pass on an unchanged tree, same
report. Knip keys each cached file on that file's own metadata. The generation is a hash of
the Knip version and `knip.json`, so a new Knip or a new configuration starts cold, and
`check` removes earlier generations. CI and the two package scripts run uncached;
`bun run clean` removes the cache.

## Adding a script

1. Create `scripts/<name>.ts`; import helpers from `lib/`.
2. Add `"<name>": "bun ./scripts/<name>.ts"` to the root `package.json`.
3. Add a unit test under `scripts/tests/` for any non-trivial logic.
4. Run `bun run check && bun test scripts`.

## Changelog & releases

`bun run changelog` wraps [git-cliff](https://git-cliff.org) (config: `cliff.toml`):

- `--init [version]` — regenerate `CHANGELOG.md` from full history (default tag: the root `package.json` version)
- `--preview [--base <ref>]` — print the current branch's entries (used by the PR bot)
- `--release <version>` — regenerate `CHANGELOG.md` including `<version>`

The release version (build, npm packaging, and changelog) resolves through
`lib/release-version.ts`: the root `package.json` version, overridable by the
`VERSION` env var, validated as semver. `bun run check:versions` keeps the root,
workspace, `crates/mangostudio-launcher/Cargo.toml`, and its root `Cargo.lock` entry in
lockstep; with `--expect <version>` it also requires `CHANGELOG.md` to carry the
`<version>` release section (the release workflow's pre-build gate).

`bun run release:prepare <version>` stages a release in one command: it bumps
every lockstep manifest (`lib/prepare-release.ts`), regenerates `CHANGELOG.md`
via `changelog --release`, and re-runs `check:versions --expect` as a
self-check. Committing and tagging stay manual.

`scripts/release/pack-npm.ts` turns `.mango/out/<arch>` binaries into the npm
distribution. See `docs/reference/releasing.md` for the full release flow.
