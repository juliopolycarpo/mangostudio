# Testing Strategy

This monorepo uses a workspace-first testing architecture under `apps/*/tests`. Production code stays in `src/`, and tests are grouped by intent as `unit` or `integration`.

## Directory Structure

```text
apps/
  api/
    tests/
      unit/
      integration/
      support/
        setup/     # test-environment.ts (bootstrap) + preload.ts
        harness/   # create-api-test-app.ts
        factories/ # insertTestUser, insertTestChat
        mocks/     # fake collaborators

  frontend/
    tests/
      unit/
      integration/
      support/
        setup/     # dom-setup.ts + bun.setup.ts (bunfig preloads)
        harness/   # render.tsx, render-with-router.tsx, timers.ts
        mocks/     # create-fetch-scenario.ts (happy-dom hook tests only)

  shared/
    tests/
      unit/
```

`support/` is reserved for helpers that remove real duplication inside a workspace. Only create subfolders that are immediately used.

## Test Taxonomy

- `unit`: isolates a single hook, component, service, route module, or utility.
- `integration`: covers a flow that crosses module boundaries inside the same workspace.
- `browser-smoke`: minimal Playwright Chromium suite covering end-to-end auth flows (signup, login, authenticated landing, logout, re-login).

### Interactive MCP coverage matrix

Keep the combinatorial protocol matrix below the browser layer. The API suites use real MCP SDK transports and the public SSE/HTTP contracts; frontend integration owns mounted and reloaded React state; Playwright is reserved for behavior that depends on an actual browser.

| Behavior                                                                                              | Owning layer              | Coverage                                                                                            |
| ----------------------------------------------------------------------------------------------------- | ------------------------- | --------------------------------------------------------------------------------------------------- |
| Text success, tool error, result cap, disabled server, Skill coexistence                              | API turn integration      | `modules/generation/mcp-turn.integration.test.ts`                                                   |
| Image, audio, text resource, binary resource, unsupported link, malformed content, durable provenance | API turn integration      | `modules/generation/mcp-turn.integration.test.ts`                                                   |
| Elicitation accept, decline, cancel, timeout, user abort, stale response, pending/terminal reload     | API route E2E             | `routes/respond-stream-mcp-interactive.integration.test.ts`                                         |
| Ordered `StreamChunkSchema` events and tool lifecycle snapshots                                       | API route E2E             | `routes/respond-stream-mcp-interactive.integration.test.ts`                                         |
| Same-server FIFO/correlation, disconnect, interrupted recovery handoff                                | API route E2E             | `routes/respond-stream-mcp-interactive.integration.test.ts`                                         |
| SDK wrapper, HTTP transport, stdio spawn/exit, session reconnect (through the Local runtime)          | API transport integration | `services/mcp/*-transport.integration.test.ts`, `services/mcp/wrapper-contract.integration.test.ts` |
| Mounted terminal elicitation, persisted MCP media, question resume                                    | Frontend integration      | `components/interactive-chat-flows.integration.test.tsx`                                            |
| Streamed todo cache update and persisted reload on chat switch                                        | Frontend integration      | `components/interactive-chat-flows.integration.test.tsx`                                            |
| Browser-only navigation, focus, download, or native rendering behavior                                | Browser smoke             | Add a focused Playwright case only when happy-dom and API E2E cannot prove the behavior             |

Interactive fixtures must use local SDK servers, explicit synchronization barriers, ephemeral ports, bounded diagnostics, and teardown assertions. They must not contact public MCP services, use production credentials, or depend on arbitrary sleeps for tool ordering.

## Workspace Runners

| Workspace       | Runner     | Environment                                    |
| --------------- | ---------- | ---------------------------------------------- |
| `apps/api`      | `bun test` | Bun native                                     |
| `apps/frontend` | `bun test` | Bun native for pure logic, happy-dom for React |
| `apps/shared`   | `bun:test` | Bun native                                     |

## Root Scripts

```bash
bun run check               # format + lint + typecheck + code health
bun run code-health         # standalone Knip unused code/dependency report
bun run code-health:production  # dependency placement in shipped workspaces
bun run test                # unit + integration (e2e is opt-in)
bun run test --unit         # API, shared, and frontend unit suites
bun run test --integration  # API and frontend integration suites
bun run test:e2e:setup     # install Playwright Chromium + OS dependencies
bun run test --e2e          # Playwright Chromium auth smoke suite (opt-in)
bun run test --coverage     # coverage collection across applicable workspaces
bun run test --all          # all lanes including e2e
bun run test --changed      # only tests affected since merge-base HEAD origin/main
bun run test --changed --base <ref>  # ... since merge-base HEAD <ref>
bun run verify              # local gate: check → test --coverage → build --all
```

`--changed` is a local fast loop, not a gate. It diffs the merge-base against
the working tree (committed, staged, unstaged and untracked files) and hands
`bun test --changed=<merge-base>` to each lane, which keeps only the test
files whose import graph reaches a changed file. Bun's walk stops at a
workspace symlink — on 1.4.2 an edit under `apps/shared` selects no api or
frontend test — and never sees a file that is read rather than imported, so a
lane runs whole instead when a workspace it imports by package name changed
(`CHANGED_LANE_DEPENDENCIES` in `scripts/lib/test.ts`, pinned against the
manifests), when one of its own non-module files changed, or, for the root
lane, when any non-module file changed. The protocol lane runs only when the
protocol surface changed. The runner prints each lane's mode and reason before
it starts. It refuses `--coverage`, since the floors need the whole suite;
`--e2e` still runs whole. A test that reads source as text rather than
importing it is invisible to `--changed`, so CI keeps running everything.

### Lane Taxonomy

| Lane        | Task name          | Workspaces            | Runner                                                | Turbo cached |
| ----------- | ------------------ | --------------------- | ----------------------------------------------------- | ------------ |
| unit        | `test:unit`        | api, frontend, shared | bun test (api: [worker processes](#api-unit-workers)) | yes          |
| integration | `test:integration` | api, frontend         | bun test                                              | no           |
| coverage    | `test:coverage`    | api, frontend, shared | bun test                                              | no           |
| e2e         | —                  | root (browser-smoke)  | Playwright Chromium                                   | —            |
| scripts     | `//#test:scripts`  | root                  | bun test                                              | yes          |

Turbo skips packages that do not define a given task, so passing all workspace
filters is safe — no per-workspace metadata is needed to gate lane participation.

A unit lane runs the sources of the workspaces it imports, not only its own (a
frontend test drives API code, an API test drives `shared`), so its cache key covers
them: `test:unit` depends on the script-less `transit` task, which hashes every
workspace upstream without running anything or making a lane wait. A unit result is
replayed only while those workspaces are unchanged. An edit in `apps/api` therefore
re-runs the API and frontend lanes, and an edit in `apps/frontend` re-runs only its
own. `scripts/tests/unit-cache-graph.unit.test.ts` pins this.

### Timeouts

Every lane sets a **15s floor** — `--timeout 15000`, passed on the command line
because `bunfig.toml`'s `timeout` key is ignored in this workspace. `bun test`
otherwise defaults to 5s, and a loaded CI runner is 4–14x slower than a dev
machine on subprocess-heavy tests, so the default leaves tests that pass in
milliseconds locally one bad runner away from failing on wall clock alone.

A per-test or per-hook timeout still wins in **both** directions: a test
declaring `20_000` keeps it, and one deliberately declaring a short budget stays
held to it. Declare an explicit timeout only where the number is part of what the
test asserts; otherwise take the floor.

> **Do not set this in `bunfig.toml`.** Bun has no `[test] timeout` key and
> ignores one **silently** rather than erroring — a 6s test still fails under
> `timeout = 20000`. `BUN_TEST_TIMEOUT` is ignored too. The `--timeout` CLI flag
> is the only mechanism that works (re-verified on Bun `1.4.0-canary.1` and
> `1.4.2`: a 6s test still times out at 5000ms under both, and passes under
> `--timeout 20000`).

Raising the floor is not a substitute for fixing a slow test. Prefer removing the
cost — replay migrations against `:memory:` rather than a temp-dir SQLite file,
and reach for a real filesystem only when the test is about the filesystem.

### Parallelism

`test:unit` in `apps/api` passes `--parallel=1` and `test:coverage:unit` passes
`--parallel=4`. Read the first as "one worker, isolated" rather than "no
parallelism": Bun's `--parallel=N` runs files in N worker processes and
**implies `--isolate`**, which gives each file a fresh global object. Isolation
is the load-bearing half. (`test:unit` then runs that one isolated worker
several times, as separate processes: see [API unit workers](#api-unit-workers).
The coverage lane goes wide inside one invocation instead, which
[Bun 1.4.3 made safe](#known-upstream-blocker-on-the-unit-lane).) Bun's default — no `--parallel` at all — runs every file in one process
off a single module graph, where the in-memory database from
`setupTestEnvironment()` and any `mock.module` registration outlive the file
that made them.

The api coverage lane is **two invocations, with opposite settings**:
`test:coverage:unit` runs `--parallel=4 --isolate=modules`, `test:coverage:integration` takes no
flag at all, and `test:coverage` delegates to
`scripts/ci/run-workspace-coverage.ts`, which runs both lanes and merges their
LCOV slices into the one staged `coverage/api/lcov.info`. The orchestrator is
there instead of an `&&` chain because a chain lets one failing unit test skip
the integration lane _and_ the merge: the red shard then uploads no integration
JUnit and no api LCOV, and a failure shared across the shards kills the merge
job on a missing input rather than reporting the test failures. Every lane runs
whatever the earlier ones did, the merge runs over whatever slices exist (none
is not an error), and the exit code is the first failing lane's. The split
itself exists because the unit
suite cannot live without isolation (the 172-failure table below) while the
integration suite cannot safely live _inside_ it — Bun's isolate machinery is
what intermittently hangs the whole invocation in CI (see [The isolate runner can hang](#the-isolate-runner-can-hang)), and the spawn-heavy integration
files are where the wedge has been observed.

Measured on `apps/api/tests/unit` (3437 tests, 301 files), Bun
`1.4.0-canary.1`, `--timeout 15000` throughout:

| Invocation                         | Result                                            |
| ---------------------------------- | ------------------------------------------------- |
| `--parallel=1` (a global per file) | 3437 pass, 188.8s                                 |
| `--isolate` alone                  | 3437 pass, 186.7s — isolation alone is sufficient |
| neither                            | 172 fail, 3263 pass, 128.7s                       |

Dropping the flag costs 172 failures, not the seven this table used to record.
The seven are still there — the same turn-recovery and checkpoint tests, now
timing out at the 15s floor rather than the old 5s default — but they are 7 of 172. The other 165 fail in **under 2ms**, on assertions rather than wall clock:
`todo repository`, `requiresExternalDisclosure`, `external turn controller` and
`external session manager` account for most of them. So the mode does not merely
buy failures that read as unrelated flakes; it buys a suite that is wrong about
its own subject matter. Nor is it a race — repeated runs return the same count.

`test:integration` deliberately does **not** take the flag. The lane passes with
`--isolate` (779 pass), but it costs 268s against 75s without — 3.5x, on a CI job
already using 7 of its 10 minutes. Isolation is the better default and the wrong
trade here; prefer substituting through production's own seams over `mock.module`
in that lane, so nothing needs a fresh global to stay correct.

Both unit scripts pass `--isolate=modules`, for the reason and with the rule the
frontend lane has (see [Sharding](#sharding)): each file gets its own
modules and preload, and the files of one worker share a global. A test that
patches `globalThis` must restore it, because the next file sees it. Measured
2026-12-22 on Bun 1.5.0, 583 files and 7698 tests, alternated runs on a shared
18-CPU machine (load 4 to 8), medians:

| Form                                      |          | global per file | `--isolate=modules` |
| ----------------------------------------- | -------- | --------------: | ------------------: |
| `--parallel=4 --coverage`, 4 CPUs, 5 runs | wall     |            93 s |                58 s |
|                                           | CPU      |           356 s |               192 s |
|                                           | peak PSS |          1.7 GB |              2.1 GB |
| `test:unit`, 6 processes, 3 runs          | wall     |            55 s |                53 s |
|                                           | CPU      |           315 s |               231 s |

Line coverage is identical, and `--randomize` with seeds 1 to 4 passes.

#### Reproducing a cross-worker race

Raising the worker count is the only way these failures appear, and two things
decide whether you find one or watch eight clean runs go by:

- **Match CI's core count.** CI runners are 4-core; a 28-core dev machine
  schedules a different race population entirely. Pin the run —
  `taskset -c 0-3 bun test --parallel=4 tests/integration` reproduced on its
  first attempt where unpinned loops on the same machine had gone clean eight
  times in a row.
- **Capture whole logs.** A file that aborts under worker parallelism reports
  through its worker rather than the reporter, so grepping the live output for
  `(fail)` misses it. Redirect to a file per run and read the failures after.

Run the whole lane, never one file: by construction these failures land in files
other than the one at fault, and the signature is a handful of failures plus a
block of tests that never ran.

#### Never bind a well-known port in a test

A fixed port is one machine-wide resource, so two files that want it cannot both
run. Ask for port 0 and read the bound port back — `createManagedProcessFixture`
and `startOAuthLoopbackServer` both report theirs, and the ChatGPT sign-in flow
builds its redirect URI from the bound port rather than from the registered
constant so tests can take an OS-assigned one
(`setChatGptLoopbackPortForTest`). Before that, `apps/api/tests/integration` at
four workers failed 5 runs in 24 with a spurious 503 from whichever file lost
the race for `127.0.0.1:1455`; after, 22 runs in 22 were clean locally and 12 of
12 on a CI runner. A test that needs a _busy_ port should bind one itself and
point the code under test at it.

The same rule covers paths: `mkdtemp` rather than a static name under
`tmpdir()`, and the managed test config directory is scoped by pid and
`BUN_TEST_WORKER_ID` and removed in `afterAll` (`process.on('exit')` does not
run under the Bun test runner).

#### Known upstream blocker on the unit lane

**Lifted on Bun 1.4.3.** The coverage lane runs `--parallel=4`; what follows is
the record of what blocked it and of what the release did and did not fix.

Before 1.4.3, `tests/unit` aborted whole files intermittently under worker
parallelism, losing every remaining case in the file it hit. It was not a
property of one machine — it reproduced on GitHub's runners:

| Host                                  | Invocation                  | Runs affected |
| ------------------------------------- | --------------------------- | ------------- |
| `ubuntu-latest`, 4-core, Azure kernel | `--parallel=4`              | 2 of 36       |
| WSL2, pinned to 4 cores               | `--parallel=4`              | 4 of 10       |
| WSL2, pinned to 4 cores               | `--parallel=8`, to a file   | 4 of 12       |
| WSL2, pinned to 4 cores               | `--parallel=8`, into a pipe | 2 of 8        |

A runner run took ~58s at four workers against 232–248s at one.

Re-measured on `1.4.3+c6da4a4d3` (2026-10-12, WSL2 pinned to four cores, 437
files, output to a file):

| Invocation                                             | Runs clean | Wall time |
| ------------------------------------------------------ | ---------- | --------- |
| `--parallel=4 tests/unit`                              | 12 of 12   | 75–82s    |
| `--coverage --parallel=1 tests/unit`                   | 2 of 2     | 270–271s  |
| `--coverage --parallel=4 tests/unit`                   | 3 of 3     | 79–80s    |
| coverage lane flags, `--parallel=1`, per `--shard=i/4` | 4 of 4     | 65–69s    |
| coverage lane flags, `--parallel=4`, per `--shard=i/4` | 4 of 4     | 19–20s    |

Every run passed the same 5,380 cases with no `epoll_ctl`, no crashed worker and
no hang. At either width the four shards claimed the same 437 files once each,
split identically. Covered lines are the same at one worker and at four
(61,807). Coverable lines are not: the merged four-shard LCOV reports 77,116 at
one worker and 77,065 at four, and two source files moved by a line or two
between otherwise identical four-worker runs. That is the run-dependent `LF:`
of [Merging is not concatenation](#merging-is-not-concatenation), and it puts
the lane's line coverage 0.05pp higher at four workers — inside the QA
verdict's 0.1pp epsilon, and worth knowing when a coverage delta that small
shows up.

The pinned soak is strong evidence against the 4-of-10 rate it replaces and weak
evidence against the hosted 2-of-36 one: twelve clean runs happen about half the
time at that rate. CI is the soak that settles it. If the abort returns there,
it is this section's error below, and the lane goes back to `--parallel=1`.

What blocked it:

The error is always

```
error: EEXIST: file already exists, epoll_ctl
      at new WriteStream (internal:fs/streams:244:58)
```

— Bun building a `process.stdout`/`process.stderr` `WriteStream` for a fresh
isolate on a descriptor the process-wide epoll set still holds from the previous
one. The victim is whichever file is loading at the time, so it is never a defect
in the test that reports it, and it is not fixable from this repository.

It is [oven-sh/bun#37968](https://github.com/oven-sh/bun/issues/37968), reproduced
and root-caused upstream — a leaked epoll registration on a reused stdio
descriptor at the isolate global swap. Note that the issue recommends
redirecting to regular files as a workaround; that made it _worse_ here, not
better, so measure before adopting it.

Two patches address it from opposite ends, and only one has shipped:

- [oven-sh/bun#44581](https://github.com/oven-sh/bun/pull/44581), **in 1.4.3**,
  closed the issue. A finished file's `process.stderr` sink is released by a
  garbage collection; when that ran inside a `Bun.spawnSync` call, the VM was
  pointed at `spawnSync`'s own event loop, so the sink's `EPOLL_CTL_DEL` went
  to the wrong epoll and the entry stayed in the main one. The next dup of the
  stdio fd to get that number failed with `EEXIST`. The patch stops repointing
  the VM, so the release reaches the right epoll. The same swap was behind the
  `spawnSync` spin described under
  [The isolate runner can hang](#the-isolate-runner-can-hang).
- [oven-sh/bun#38008](https://github.com/oven-sh/bun/pull/38008), **still
  open**, ends the outgoing file's stdio sinks at the global swap so nothing
  leaks in the first place.

> **The leak is still there; the collision is what went away.** Counting how
> many of an isolate's fds point at the same pipe as fd 2 — PR #38008's own
> regression test — gives `4 6 8 10 12 14 16 18` across eight files on
> `1.4.0-canary.1+32e87032b`, on `1.4.2+744846f84` and on `1.4.3+c6da4a4d3`
> alike: two leaked per file, still climbing, under `--isolate` and
> `--parallel=1` (a flat `4` without isolation). Only #38008 flattens it. So
> 1.4.3 removes the one known path from that leak to a failure, not the leak; a
> suite with thousands of files per worker still accumulates descriptors.
>
> A release note is not proof a patch shipped. Check the tag:
> `gh api repos/oven-sh/bun/compare/<merge-sha>...bun-v<version> --jq .status`
> answers `ahead` when the tag contains the merge commit.

Do not read the stack frames below `new WriteStream` as the cause. They usually
point at `google-logging-utils` inside `google-auth-library`'s module init
(reached from `@google/genai`), because that package copies the `process` module
namespace and so materializes both streams eagerly. Loading `@google/genai`
lazily removes those frames and the aborts continue — measured, not assumed. It
is the messenger.

Redirecting the run to a file makes it likelier but is not the cause; it happens
through a pipe too, which is what CI gives it.

So before 1.4.3 the unit lane could not take Bun's _in-process_ worker
parallelism (the integration lane could: 12 of 12 clean at four workers on a
runner, 50.6s against 71–75s unflagged). Its plain run took separate processes
instead, each of them a one-worker `bun test` that never shares an isolate with
another, and still does: see [API unit workers](#api-unit-workers).

#### The isolate runner can hang

The abort above is the loud failure. The quiet one: a `bun test` in isolate
mode — **including `--parallel=1`** — sometimes never exits. Every lane that
finished shows its summary, the log freezes, and the job burns its whole
`timeout-minutes` before the runner kills orphaned `bun`/`turbo` processes. A
milder form of the same wedge shows up as `spawnSync git --version` stalling
15s+ inside integration files (visible via `MANGOSTUDIO_SPAWN_DIAGNOSTICS`),
timing out tests with `killed 1 dangling process`.

Observed on stock Bun 1.4.0 across at least seven CI runs (different PRs and
`main`) in the week after the 1.4.0 pin, always in the api coverage lane — the
only isolate-mode lane in the shard matrix. Upstream this is
[oven-sh/bun#39709](https://github.com/oven-sh/bun/issues/39709) (isolate
runner never exits after its per-file work; dropping `--isolate` removes it)
and [oven-sh/bun#39584](https://github.com/oven-sh/bun/issues/39584). In the
234-run soak recorded above, the only build with zero hangs across 85 runs was
the [oven-sh/bun#38008](https://github.com/oven-sh/bun/pull/38008) build, so
that patch is the unblock for this too.

**Still true on the 1.4.2 pin (re-checked 2026-09-27).** None of #38008, #39709,
#39584, or #37190 — the candidate fix for #39584 — is merged upstream; #39709
has no fix in flight at all. Both mitigations below stay. What 1.4.1 _did_ ship
is adjacent and easy to mistake for the unblock:

- `bun test --isolate` no longer keeps a finished file's module graph alive when
  that file called `mock()`, `spyOn()`, `mock.module()` or `Bun.plugin()`. That
  is a **memory leak**, not the hang — worth having on a lane that mocks in
  nearly every file, but it does not retire the watchdog.
- A `bun test --parallel` hang when a worker exited before finishing startup.
  Narrower than #39709, which parks _after_ every per-file child has finished.
- 1.4.2 closed a `FileSink` double-close on a **failed** epoll registration.
  Same file, different bug: #38008 is a leaked dup on a **successful** one.

Re-check the merge state of #38008 before reading a quiet lane as a fix.

**Re-checked on the 1.4.3 pin (2026-10-12).** #39709 is still open with no fix
in flight, and #38008 is still unmerged. What 1.4.3 did ship is
[oven-sh/bun#44581](https://github.com/oven-sh/bun/pull/44581), which removes
the `spawnSync` spin — the milder form above, where a finalizer run inside
`spawnSync` drifted that loop's poll count until a later call spun at 100% CPU
to its timeout — along with the isolate realm fencing in #41831, #42110 and
#44279 and the crashed-worker cleanup in #41467. In the first 65 CI runs on the
pin, 460 shard test steps had a median of 48s and a maximum of 120s; none
reached the watchdog's bound, so it killed nothing. The watchdog stays until
#39709 closes: the runner-never-exits form has no fix, and a quiet week was
also what the lane looked like before it first hung.

Two mitigations are in place until it closes:

- The api **integration** suite runs outside isolate mode (see
  [Parallelism](#parallelism)).
- Every CI test invocation runs under `scripts/ci/run-tests-watchdog.ts`,
  which kills the invocation's process group after a per-attempt bound and
  retries once, restoring the timings baseline first so the retry computes the
  same shard partition as the other shard jobs. Test failures or unhandled
  errors reported before the hang still fail the invocation after a clean
  retry, even when crash retries are disabled. A retry never overwrites the
  first attempt's log: it is renamed to `<log>.attempt-1`, and the shard and
  frontend jobs upload `coverage-run.log.attempt-1` with their results artifact.

**Numbered-shard bound, 2026-11-05.** [CI 41961144859 on `442ccd0b`](https://github.com/juliopolycarpo/mangostudio/actions/runs/41961144859/job/127030686924)
killed a still-progressing attempt at 240s. Its healthy retry completed the
coverage command in 238s. The old bound left almost no allowance for runner
variation. The numbered shards now allow 480 wall-clock seconds per attempt,
roughly twice that observed healthy step. Two attempts plus a 120s reserve for
setup, cleanup and reporting fit the 18-minute job limit. Output does not reset
this timer. A wedged attempt can therefore take four minutes longer to detect
than under the former 240s bound; healthy commands and the shard/worker topology
are unchanged. Requalify this bound when the healthy workload grows.

That run also exposed a receipt fixture forwarding a synthetic failed-test
line into the enclosing Bun log. An outer timeout then retained the fixture's
finding after a clean retry. Receipt fixtures now capture their child output;
their own logs and failure receipts still exercise retained findings.

**Why "re-run failed jobs" used to re-hang while "re-run all jobs" passed:**
the hang follows specific files, and the file-to-shard partition is a function
of the resolved timings baseline. Rerunning only failed jobs reuses the
snapshot from the successful `changes` (Preflight) job in `ci.yml`, so the trigger files
land on the same shard. Rerunning all jobs can pick up a newer baseline
that moves those files.

### Sharding

Sharding came first because `--parallel=N` was blocked and `--shard=i/N` was
not. Workers put concurrent isolates inside **one** Bun process, which was the
precondition for the abort above. A shard is a subset of files run by a process
that never shares itself with another shard, so that precondition never exists.
The two compose, and since Bun 1.4.3 they do: each shard runs the api unit lane
at `--parallel=4`, and `--timings` balances both the shard split and the
workers inside it.

What sharding does _not_ sidestep is [the isolate runner hang](#the-isolate-runner-can-hang): that needs no concurrency, only isolate
mode, so it rode along into the shard jobs until the api integration suite
left isolate mode. More shards is not a defense either — it only reshuffles
which shard the trigger files land on.

`bun run test --coverage --shard=i/N` splits every **sharded** lane at once;
each takes the flag through `MANGOSTUDIO_BUN_TEST_ARGS`. `--shard` requires
`--coverage`: it is the only lane with a merge step behind it, and a shard of
any other lane would run a fraction of the files and exit 0.

**The frontend lane does not shard.** Bun's LCOV cannot be reassembled from
slices (see [Merging is not concatenation](#merging-is-not-concatenation)), so
its coverage has to come from one invocation. CI runs it whole in its own job
via `bun run test --coverage --only=frontend`, parallelised in-process instead:
`--parallel=4`, adopted (with a global per file) after a 12-run soak of the full
167-file suite pinned to four cores came back 12/12 clean — 1397 pass / 0 fail every
run, zero `epoll_ctl`, zero hangs, ~34s per run against a ~102s serial
baseline. The lane registry (`scripts/lib/test-lanes.ts`) carries the
`sharded` flag, and `test-lanes.unit.test.ts` pins that the frontend's script
cannot even receive `$MANGOSTUDIO_BUN_TEST_ARGS`.

> The soak mattered because oven-sh/bun#37968 (the fd-leak/`epoll_ctl` abort)
> was open upstream when the lane was adopted. Bun 1.4.3 closed it by removing
> the collision, not the leak (see
> [Known upstream blocker on the unit lane](#known-upstream-blocker-on-the-unit-lane)). If CI ever reproduces it, drop to
> `--parallel=2` first — parallelism _divides_ the stale-registration
> accumulation across workers, so serial `--isolate` concentrates rather than
> avoids it.

All three frontend scripts pass `--isolate=modules`: each file still gets its own
module graph, preload and happy-dom window, but the global object is shared, so
compiled code carries from one file to the next. Measured 2026-12-22 on Bun
1.5.0, 441 files and 4732 tests with `--coverage`, pinned to four CPUs of a
shared 18-CPU machine (load 8 to 36), six alternated runs each:

| Median                | `--isolate` | `--isolate=modules` |
| --------------------- | ----------: | ------------------: |
| wall                  |        92 s |                76 s |
| CPU (user + sys)      |       336 s |               226 s |
| peak PSS, all workers |      2.4 GB |              3.4 GB |

Unpinned, wall time does not change (about 59 s) and CPU drops by a fifth.
Coverage totals match, and ten consecutive `test:coverage` runs passed.
Built-in modules (`node:fs`) are shared between files in this mode and Bun does
not undo a write to their exports, so substitute them with `mock.module`, or with
`spyOn` and a restore, never by assignment.

The DOM is Bun's own `environment = "happy-dom"` (`bunfig.toml`), not a preload
that registers it. That took the coverage run from 60.0 s to 44.7 s on four
cores (medians of four alternating pairs, 2026-12-23), with a quarter less CPU
time. Under it `flushAsyncRender()` waits two timer turns: with one, a React
Query result could arrive just after the wait ended.

CI runs two numbered shards, the separate frontend job, and one merge job
(`.github/workflows/test.yml`). Where the sharded run's time went when the
split was designed, measured on run 32331139863 (four-core runner, Turbo
running the lanes concurrently, the frontend then still on Vitest at 189.4s):

| Lane                                          | Files | Duration |
| --------------------------------------------- | ----- | -------- |
| `apps/api` `bun test --coverage --parallel=1` | 398   | 278.3s   |
| `apps/runtime`                                | 63    | 26.4s    |
| root `test:scripts`                           | 81    | 16.3s    |
| `apps/shared`                                 | 54    | 1.8s     |

The shard boundary is a slice of _every_ sharded lane rather than one job per
workspace: a per-workspace split leaves `apps/api` alone at 278s.

The earlier four-shard configuration came from five first-attempt hosted CI runs
each at 4, 6 and 8 shards on 2026-10-11/12 UTC. The runs were interleaved sequentially on
frozen source [`683f69a`](https://github.com/juliopolycarpo/mangostudio/commit/683f69a57b798ea85f4fa93184e17acf3de3ce41),
with Bun 1.4.3 and the shipping native runtime profile. The variants changed
only the count, matrix and job name. The latency rule fixed before testing ranked
counts by median from workflow `run_started_at` to completion of `Test / Merge
shard results`, with Test job runner-seconds breaking a tie. A shard test step at or
above 147 seconds would reject that count, preserving 30% headroom under the
existing 210-second watchdog.

| Shards | Median Test end | Observed range | Median Test runner-seconds | Median summed shard queue | Worst shard test step |
| ------ | --------------- | -------------- | -------------------------- | ------------------------- | --------------------- |
| 4      | 291s            | 246s to 902s   | 588s                       | 8s                        | 120s                  |
| 6      | 288s            | 225s to 306s   | 678s                       | 121s                      | 78s                   |
| 8      | 342s            | 277s to 1248s  | 759s                       | 433s                      | 62s                   |

Test runner-seconds sum the elapsed execution of every `Test /` job, including
the frontend, timings resolver and merge. The resolver was a separate job when
these were measured; it is now a step of `ci.yml`'s Preflight job. Summed shard queue measures each
numbered shard's `created_at` to `started_at`; it is aggregate waiting, not
the workflow's critical path.

Four was the count that comparison deployed, to reduce runner demand. Its observed median Test
end was 51 seconds lower than eight, with 171 fewer Test runner-seconds.
Six ranked first under the latency rule, but its three-second lead over four
is small relative to the observed variation. Four used 90 fewer Test
runner-seconds than six and had less aggregate queue waiting. Its worst shard
test step stayed below the 147-second rejection limit. The shard watchdog was
then raised from 210 to 240 seconds, twice that 120-second worst step, so a
loaded runner has more room before a slow shard is killed as a hung one. Two
240-second attempts still fit the job's 10-minute timeout: the other steps took
at most 45 seconds in these runs. The cohort ran under the 210-second bound and
did not exercise the new one. This cohort does not
establish a universal optimum or isolate shard count from ambient account
load. Timing baseline keys varied, and each eight-shard run restored one root
Turbo task while the four- and six-shard runs missed all root tasks. Manual
dispatch skipped QA Metrics, which requires normal PR CI separately.

Every run retained the same case identities and outcomes: 13,981 passed and
82 skipped. Coverage source-file inventories matched, and every four- and
six-shard run retained the initial control's positive-hit lines. The final
[eight-shard control](https://github.com/juliopolycarpo/mangostudio/actions/runs/38193748435)
had 28 fewer positive-hit lines in `shared`'s `instance-reader.ts` after its
timings baseline split related test files across processes. Cases and outcomes
still matched. Source and raw-report inspection support a within-control LCOV
attribution variation; Bun's precise internal mechanism was not reproduced.
The sample remains in the comparison with that reviewed limitation. This audit
does not establish full branch or function coverage equivalence.

The comparison predates the subsequent SDK and external-notice changes on
main. The chosen configuration is validated on updated source separately;
these timings do not compare the new workload across counts. Re-measure after
a runtime profile or CI concurrency/topology change.

The previous configuration used three shards with the api unit lane at
`--parallel=4`. The comparison above ran that lane at one worker per shard, so
it did not rank three. The initial three-shard estimate used per-lane times
from one four-shard run on main
([38202725009](https://github.com/juliopolycarpo/mangostudio/actions/runs/38202725009)),
where the api lane runs unit then integration back to back and root scripts
runs beside it:

| Shard | api unit | api integration | root scripts | Test step |
| ----- | -------- | --------------- | ------------ | --------- |
| 1     | 50s      | 32s             | 58s          | 82s       |
| 2     | 55s      | 30s             | 65s          | 86s       |
| 3     | 39s      | 29s             | 30s          | 68s       |
| 4     | 46s      | 73s             | 25s          | 119s      |

The initial estimate assumed the unit lane would get about 2.5x from four
workers on a runner shared with root scripts, against 3.4x on four idle local
cores. Redistributing those totals over three shards gave roughly 25s of unit,
55s of integration and 60s of root scripts per shard, a step near 80s.

The parent's first hosted run at four unit workers, still at four shards,
was [38208603805](https://github.com/juliopolycarpo/mangostudio/actions/runs/38208603805),
on source [`74f557a5`](https://github.com/juliopolycarpo/mangostudio/commit/74f557a5a6843ffcf1e60f6bf428e5428105efc4):

| Shard | api unit | api integration | root scripts | Test step |
| ----- | -------- | --------------- | ------------ | --------- |
| 1     | 21.0s    | 38.1s           | 62.7s        | 62.8s     |
| 2     | 25.4s    | 31.2s           | 72.9s        | 73.0s     |
| 3     | 27.7s    | 29.8s           | 43.3s        | 57.8s     |
| 4     | 19.2s    | 73.6s           | 28.3s        | 93.2s     |

The unit lane improved about 2.0x between these observations, and root scripts
bounded two of the four shards. Redistributing the newer totals over three
shards gives about 31s of unit, 58s of integration and 69s of root scripts
per shard. Unit and integration run back to back, so this projects to a step
near 90s. A shard drawing both slow integration files and a long root slice
could exceed 110s. These runs are on different source revisions and do not
establish a paired speedup or a distribution for three shards.

The current two-shard configuration adopts the completed
[2026-10-25 topology experiment](https://github.com/juliopolycarpo/mangostudio/blob/59db10fb13434f3e6ecf1da8dc9fc31a074d08a4/docs/reports/2026-10-25-test-topologies/report.md),
on fixed source `87442739` with Bun 1.4.4. All three two-shard runs passed with
the same inventory as three shards: 15,516 passed and 92 skipped. Median Test
latency was 238s versus 237s (+0.4%); aggregate Test runner time was 510s versus
604s (-15.6%). Including the common runtime build, median pipeline latency
was 314s versus 311s and aggregate runner time was 582s versus 675s.

The owner explicitly chose adoption despite the report's conservative
recommendation to retain three shards: one two-shard sample reached 155s,
exceeding the experiment's preventive 147s criterion. That criterion is not
a production gate. At adoption, the numbered-shard watchdog used 240s per attempt
with a timeout retry and 10-minute job limit. The current 480s/18-minute bound is
qualified above. Frontend remains a separate whole lane with its existing 210s
watchdog. Internal parallelism,
seeds, assertions, coverage floors and cache/security policies are unchanged.

These are three hosted samples, not a stable tail-latency estimate or proof
of a universal optimum. Median block CPU was 772.9s at two versus 663.8s at
three, with overlapping variation and no strong causal conclusion. Lower
runner time does not establish lower CPU use or monetary savings. The report
preserves failed attempts and remote evidence; its shell ZIP/log download
failures and incomplete consolidated ZIP limit exact line-hit comparisons.
The adoption PR's ordinary full CI validates the production topology; it is
not a new benchmark round and does not relax any correctness or coverage gate.

Changing the count requires three matching edits: `SHARD_COUNT`, the matrix
list, and the shard job's `name`. `env` is unavailable in `jobs.<id>.name`, so
the `/2` there cannot interpolate the value.

#### Root scripts workers

The unit phase of `bun run test` runs `test:scripts:workers` through
`scripts/run-test-workers.ts --lane=root`. The command after `--` remains
`bun test --timeout 15000 scripts`. Six workers is the POSIX default, capped
at half the CPU cores with a minimum of one. Windows defaults to one;
`MANGO_TEST_WORKERS=<1-8>` overrides either default. Each worker runs explicit
files chosen from tracked weights, see
[Balancing workers by tracked weights](#balancing-workers-by-tracked-weights).

The original `test:scripts` command remains serial for coverage, CI shards,
and changed-file selection. Its report is `.mango/artifacts/junit/root.xml`;
the plain workers merge into `.mango/artifacts/test-workers/root.xml`, away
from coverage evidence. The worker task is cached with its runner import
closure and test inputs. Worker width is a Turbo `passThroughEnv`, so changing
width reuses the same successful result.

`bun test scripts` matches paths containing `scripts`, including two API
files outside `scripts/`: `wsl-runtime-scripts.integration.test.ts` and
`runtime-slot-scripts.test.ts`. The root lane inventories both. The runner
requires every file exactly once and complete, nonempty worker reports before
accepting its merged report. Serial comparisons qualify case and outcome parity.

The first width comparison, made when the split was Bun's round-robin
`--shard`, used three serial samples and three at each candidate width on source `49bb715f686620f94e04e650c229ca34a8b5ca96`, under WSL with direct
lane commands and no Turbo hits. All reports contained 2,599 cases across 182
files: 2,586 pass, 13 skip, zero fail. The rule selected the smallest clean
width within 10% of the fastest median; four was within that band and reduced
median wall time by 54.59% from serial. One cell overlapped known external host
activity and was replaced under the original conditions, preserving its
original parity evidence.

| Width  | Median wall | User CPU | System CPU | Linux process-tree peak RSS |
| ------ | ----------- | -------- | ---------- | --------------------------- |
| Serial | 211.51s     | 61.89s   | 39.24s     | 562,796 KiB                 |
| Four   | 96.05s      | 68.99s   | 42.13s     | 990,940 KiB                 |
| Six    | 109.21s     | 69.81s   | 40.67s     | 1,330,468 KiB               |
| Eight  | 90.12s      | 68.27s   | 39.87s     | 1,790,156 KiB               |

These medians compare the same runtime feature set: the measurement runtime
was built together with the fake Cursor example, enabling the SDK testing
feature. They do not qualify a default-only runtime or native Windows width.
Process-tree RSS counts shared pages per process and excludes native
PowerShell memory. Final correctness uses a separately built default runtime,
whose checksum must remain unchanged while building the fake example.

That table is the round-robin split. The weighted split moved the default from
four to six; its measurements are in the weights section below.

The actual root workers and launchers retain `--no-orphans`. Named handshake,
signal, watchdog and cancellation fakes use `fixtureChildEnvironment()` with
Bun's inherited orphan marker set to zero, so their deliberately surviving
children remain available to the existing lifetime and cleanup assertions.
The regression cases run through the actual root worker and require the
selected outcome plus the full lane census.

#### API unit workers

`bun run test` (and `bun run --filter @mangostudio/api test:unit`) splits the API
unit lane across worker processes. The script is
`scripts/run-test-workers.ts --lane=api-unit -- bun test --timeout 15000
--parallel=1 tests/unit`: the command after `--` is the serial lane, unchanged,
and the runner starts it N times with `--shard=i/N`.

| Worker owns  | How                                                                                                                                                            |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| its files    | Bun's `--shard=i/N`: round-robin over the sorted file list, so a file set always splits the same way                                                           |
| its home     | each worker starts through `scripts/with-test-home.ts`, a `<tmpdir>/mangostudio-test-home-<random>` of its own, which also scopes the managed config directory |
| its database | the preload's `:memory:` database, one per process                                                                                                             |
| its ports    | every unit test binds port 0 (audited: no fixed-port bind under `tests/unit` or `tests/support`)                                                               |
| its report   | `--reporter=junit` to `worker-<i>-of-<N>.xml` in a directory made for this run and removed at the end                                                          |

Each worker also runs with `--no-orphans`, so the `bun test` behind a launcher
that gets a `SIGKILL` (the last step when a cancelled worker ignores `SIGTERM`)
exits with it, and takes down what its tests started. (`--parallel=1` runs the
files in that one process; there is no separate test worker.) The launcher cannot
forward that signal and cannot clean its home, so that home stays in the OS temp
directory, as the launcher's section below says it does.

Width is six, capped at `floor(cpus/2)`. The cap is there because the lane
shares the host with the other lanes of `bun run test` (the root scripts, frontend
and shared lanes run beside it, the integration lane after it), and the 15s case
timeouts are what an oversubscribed CPU breaks first. `MANGO_TEST_WORKERS=<1-8>`
overrides it; `1` is the serial lane. The variable is a Turbo `passThroughEnv` of the
task, not an `env` entry: the merged result is the same at any width, so it stays out of
the cache key. The runner and everything it loads are in the task's `inputs`
(`apps/api/turbo.json`; `api-lanes-hermetic.unit.test.ts` derives the import closure and
fails on a file missing from it).

**On Windows the default is one worker**, the serial lane. With six concurrent processes
`chatgpt-loopback.test.ts` failed with `ECONNRESET` in 12 of 72 runs (0 of 40 serially),
and a bare Bun server that sends `Connection: close`, or stops while it answers, was reset
in about 40% of requests under six processes there (3 of 100 in one process), with no
MangoStudio code involved. That is a connection-teardown problem to understand before
Windows goes wide. `resolveWorkerCount` carries the `win32` branch to lift, and
`MANGO_TEST_WORKERS=6` overrides it meanwhile. The root scripts lane is the one exception:
its `workers.windowsWidth` is two, because served serially it took 560 to 660 s of the
native qualification's 900 s `bun run test` deadline (115 passing Windows runs between
2026-11-06 and 2026-11-19: median 774 s, 90th percentile 842 s, worst 907 s). Windows runs
it with the tracked weights, from the Windows table (`WINDOWS_LANE_WEIGHTS`): by `--shard`
its two workers took 660 s and 371 s of 366 files, because the files that are slow there
(`check-cache`, the install layout tests, the watchdog tests) are not the ones that are slow on Linux.

The lane fails, naming `api-unit worker i/N`, when a worker:

- exits non-zero, is killed by a signal (an OOM kill reaches the runner as
  `128 + 9`), cannot be started, or is cancelled (an interrupt of the runner
  stops every worker, then exits `128 + signal`);
- exits 0 but wrote no report, wrote a cut-off one, or ran no case.

A failing worker does not stop its siblings, because the serial lane also
reports every failure. After the workers end, the files their reports name must
be exactly the files under `tests/unit`, each in one report: a file in two
reports, in none, or outside the directory fails the lane and names the first.
A test file that registers no case at all is invisible to JUnit and so fails
that last check; register a skipped case instead of an empty file.

The merged report is written to `.mango/artifacts/test-workers/api-unit.xml`
only when every worker left a whole report, and the previous one is removed
first, so a failed lane (or a selected run, which writes none) cannot leave the
last green run's totals. It is deliberately not the lane's `junitPath` under
`.mango/artifacts/junit/`: that is the coverage run's evidence, read by the QA
gate and the shard merge, and a plain run must never leave a green report there
for a coverage lane that died before writing its own.
It holds every worker's `<testsuite>`, with the header counters summed. The case
and outcome set equals the single-worker lane's, which
`test-workers.unit.test.ts` asserts with named fake workers (and names the first
missing or extra case when it does not).

Things this deliberately does not do:

- **Coverage stays one invocation.** `test:coverage:unit` never goes through
  this runner: a union of per-process LCOV carried 3,501 extra zero-hit line
  keys across 249 sources on two strict comparisons, with identical cases and
  covered lines, and nobody has found the cause. It goes wide with Bun's own
  `--parallel=4` instead, where one invocation writes one LCOV and there is
  nothing to union. CI's Test job is coverage with shards, so this runner does
  not change it.
- **No timings file.** The split would then depend on an untracked file that every
  coverage run refreshes, and rotate between runs (see
  [Why API integration keeps a split that is a function of the commit](#why-api-integration-keeps-a-split-that-is-a-function-of-the-commit)
  for what that costs). Round-robin is a function of the file set. The root and
  API integration lanes balance by tracked weights instead; see
  [Balancing workers by tracked weights](#balancing-workers-by-tracked-weights).
- **A selected run is one process.** `bun run test --changed` appends
  `--changed=<sha>` after the lane directory; anything there selects files, so the
  runner starts the command through the launcher as it always was. A split run would
  hand some workers no file, and the file-set check would have nothing to compare.
  The root lane's selected run on POSIX adds Bun's own `--parallel=<width>` to that
  one process (`selectedRunCommand` in `scripts/run-test-workers.ts`; the width is
  the lane's, so `MANGO_TEST_WORKERS=1` restores the serial command). Bun still
  picks the files, so only their schedule changes. Measured on an 18-core host with
  an edit to `scripts/lib/log.ts`, which selects 81 of 376 files: 177.8 s serial,
  46.4 s with `--parallel=6`, both 1,948 pass, 7 skip, 0 fail. The run is the local
  `--changed` loop, never the gate; CI runs the whole lane.

A fixed port or a fixed path under the shared temp directory is what would break
here. The rule in
[Never bind a well-known port in a test](#never-bind-a-well-known-port-in-a-test)
therefore covers the unit lane too: a test that breaks that rule fails only when
two workers happen to run it side by side.

The lane trades memory for wall time. Measured on a 34-CPU WSL host (Bun 1.4.2,
the same 5,231 cases in 428 files at every width, merged JUnit equal to the serial
one, median of three interleaved runs, lane run directly):

| Workers | Wall    | CPU (user+sys) | Peak resident memory, process tree, sampled |
| ------- | ------- | -------------- | ------------------------------------------- |
| 1       | 253.2 s | 328 s          | 1.1 GB                                      |
| 4       | 76.0 s  | 342 s          | 1.8 GB                                      |
| 6       | 48.6 s  | 306 s          | 2.4 GB                                      |
| 8       | 38.1 s  | 295 s          | 3.1 GB                                      |

The default is six: the rule fixed before the 6 and 8 runs was to move
off four only for a width whose median wall time was at least 10% lower with every
report equal and no failure, and to take the smaller if both qualified. Both did
(0.64 and 0.50 of the four-worker time), so eight is available through
`MANGO_TEST_WORKERS=8` for a run of this lane alone, but it is not the default:
inside `bun run test` the unit phase is bound by the root scripts lane (about
160 s), which a wider API lane does not shorten. At every width one worker holds
the wall, 17% to 25% above the mean, and it is the same one run after run, because
the split is a function of the file set.

`scripts/tests/test-workers-shard-contract.unit.test.ts` pins what the check relies
on from Bun (every file in exactly one shard, the same split twice, the same files
`bun test` discovers, and that `--no-orphans` takes a killed launcher's `bun test`
and the child one of its tests started down with it) by running real Bun over a
throwaway tree.

#### API integration workers

`bun run test` and `bun run --filter @mangostudio/api test:integration` also use
`scripts/run-test-workers.ts`. Integration defaults to four workers, capped at
half the available cores. `MANGO_TEST_WORKERS=<1-8>` overrides the width. Each
worker runs the unisolated command, `bun test --timeout 15000`, over the
explicit files its tracked-weights split gives it (see
[Balancing workers by tracked weights](#balancing-workers-by-tracked-weights)).
It does not use Bun's in-process `--parallel` or a timings file. Coverage keeps
its existing single-process, unisolated command and CI `--shard=i/N` matrix.

The integration workers own their temporary homes and managed config paths,
in-memory databases, OS-assigned ports and separate reports, as the unit workers
do. Helpers that start a real server or runtime create a fresh scratch directory
and request port 0. An ambient `MANGO_HOME` is removed before starting a worker,
so it cannot redirect every runtime to the developer's shared home. Selected
runs use the same filter before taking the serial fallback. A fixture
that needs a runtime home sets its own scratch path on the child.

On POSIX each integration worker leads its own process group. After it exits,
the runner gives descendants two seconds to finish and checks for live members
of that group. On Linux it also looks for the worker's unique environment token,
which finds children that started another session. A live descendant fails the
lane with `expected live descendants: 0 | received: N`, its PID and command. The
runner kills it before returning the failure. An unreadable process table also
fails. Zombies are excluded because they hold no ports or locks. `--no-orphans`
is omitted on this path so Bun cannot kill the evidence before the check.
Podman's rootless pause process, whose whole command line is exactly
`catatonit -P`, is not a leftover: the first `podman` call of a user starts it,
it is meant to outlive that call, and it inherits the calling worker's
environment token. The check neither reports nor signals it, and prints one note
per ignored process (pid, group, session, start time, and only its `PWD` and `_`)
so a run can say what started podman. The exemption relies on the process being
podman's own state: that holds only while `catatonit -P` is the exact command
line, and it does not hold for a pause process in the worker's own group, which a
group SIGKILL would take with it. When one shares the group, the sweep sends no
group signal and kills the token-carrying members by pid instead.

A test must not start a container engine on the host to begin with. The sweep in
`local-unavailable-guard.integration.test.ts` requests every parameterless `GET`
route of the real application, and `GET /api/environments/containers` ran
`docker version` and `podman version` there, which is what started the pause
process. The sweep now skips that route and keeps recording fakes for both CLIs
first on `PATH`, failing if any test in the file still runs one.

On POSIX every worker of every lane, settling or not, leads a process group of
its own. A test that signals its own group (`process.kill(0, ...)`) ends that one
worker, which the lane reports by name, instead of the lane runner and `bun run`.
Cancellation signals the worker's group, and the group is SIGKILLed once the
worker has exited, so a stray child cannot outlive it, but only when the process
table shows a live member of that group carrying the worker's token: a group id
is free once its leader is reaped, so an empty group, or one a stranger without
the token now holds, gets no signal. Only a settling lane reports such a child
instead of killing it silently. Group ids are validated
(an integer above 1) before a negative-pid kill. Windows has no process groups and
keeps its plain child.

Cancellation sends SIGTERM to the whole worker group and, on Linux, to
token-bearing children that left the group. It escalates both to SIGKILL
after at most two seconds, which leaves settlement its full grace before the outer runner's five-second deadline.
Output readers have a bounded drain grace so an inherited pipe cannot hold the
lane open forever. The worker, settlement and cancellation regression tests use
real fake processes as well as named process-table fakes.

Windows retains a serial default with `--no-orphans`. The POSIX settlement guard
does not run there; Windows integration concurrency and leftover diagnostics
are unqualified. The override is available for explicit experiments. On macOS
the guard sees group members through `ps`, but has no Linux environment-token
fallback. A process that starts a new session and discards its inherited
environment is outside the Linux guard's evidence too.

The report goes to `.mango/artifacts/test-workers/api-integration.xml`, leaving
coverage evidence alone. Every owned file must occur in exactly one whole
worker report. Named fake workers compare the full merged case and outcome
multiset with the serial lane, including skips. The live soak compares the same
sets and records post-run descendants independently of the runner's guard.

#### Balancing the split by time

> An earlier revision of this section concluded that **no timings file was
> needed** and that `--timings` would buy "under 1%". That was reasoned from the
> slowest single file (20.2s of 348s) as the lower bound on the critical shard.
> The reasoning was wrong: the imbalance does not come from one big file, it
> comes from five lanes each round-robining their own file list, and the sums
> landing unevenly. Re-measured from real per-file durations on Bun 1.4.0:

| Split                                 | Critical shard | Spread across shards |
| ------------------------------------- | -------------- | -------------------- |
| Round-robin (Bun's default `--shard`) | 69.6s          | 34.5s                |
| `--timings`, each lane balanced       | 58.6s          | 16.4s                |
| Perfect joint balance (not reachable) | 45.0s          | 0s                   |

Bun's `--shard=i/N` is a **round-robin over the alphabetical file list** — file
at index `k` runs on shard `k % N + 1` (verified against `apps/shared`). Given
`--timings=<file>`, it balances by measured duration instead.

The joint optimum is out of reach because each lane balances independently, and
they all put their own slowest file on the same shard index — `apps/api` (8.7s),
root (9.6s) and `apps/runtime` (6.5s) all land on shard 1, which is why the
balanced critical shard is 58.6s rather than the 45.0s mean.

**The timings file is a correctness dependency, not just a speed one.** Under
round-robin, all N shards derive the same partition independently and _cannot_
disagree. Under `--timings` the partition is a function of a shared file, so N
shards reading different bytes will not cover the file set between them — some
files run twice, others not at all, and every shard still exits 0. Three things
hold that down:

- The resolver restores one trusted-main cache entry and uploads its contents
  as a same-run artifact. All test jobs download that artifact. On a cold
  cache, it contains only a source marker, so every shard uses file order.
  The snapshot, shard results, and test metrics stay available for 30 days
  so targeted reruns can reuse artifacts from successful jobs.
  Only the merge job on a successful `main` push writes a new baseline, after
  the test jobs pass and their receipts, coverage and timings merge.
- `scripts/ci/merge-timings-shards.ts` fails the run if two shards claim the
  same file, which is the observable symptom of a disagreement.
- A **missing** file is tolerated by Bun and falls back to round-robin, so a cold
  cache degrades to the old behaviour instead of failing. A **malformed** file is
  a hard error — including `{}` — so nothing writes a placeholder.

The root `//#test:scripts` lane uses the same snapshot. Turbo explicitly hashes
`.mango/artifacts/timings/root.json` along with the shard arguments and restores
both the JUnit report and the updated timings slice on a cache hit.

#### Why API integration keeps a split that is a function of the commit

`api-integration` files share one module graph, so the other files in a shard
decide what each file inherits, including the in-memory database from
`setupTestEnvironment()`, any
`mock.module` registration, the memoized `getAuth()`. A timings-balanced
partition is a function of a file that `--update-timings` refreshes every run and
CI caches across runs, so it **rotates**: a file's companions change from run to
run, and the shard a file lands on moves with the baseline. A leak then surfaces
as an intermittent failure in a file nobody touched. This is not hypothetical —
PR #951's own first CI run failed on shard 3 because `app.ts` snapshotted
`getConfig().corsOrigins` at module evaluation, so _which file imported `app`
first_ decided what the CORS gate saw.

Round-robin is derived by each shard from the file set alone, so the same commit
always produces the same partition and a leak is reproducible from the SHA.
Measured on the 101-file lane (Bun 1.4.0, 85.3s total, `--shard=i/8`):

| Split                           | Critical shard | Reproducible |
| ------------------------------- | -------------- | ------------ |
| `--timings`, balanced (rotates) | 20.3s          | no           |
| Round-robin (`--shard=i/N`)     | 29.9s          | yes          |

The rule is that the partition is a function of the commit, and round-robin was
one way to meet it. The tracked weights are another: they are committed, like the
file list, so the CI coverage shards now split by them too (see
[Balancing workers by tracked weights](#balancing-workers-by-tracked-weights)).
The same commit gives the same files in the same shard and the same order inside
it, and no timings snapshot goes into the split, so a retried shard gets its
first attempt's partition.

The round-robin cost showed up at two shards. The lane has 168 files, and the
JUnit `time` of each file, averaged over four main CI runs (2026-11-27, 236 s
in all), puts 65 s and 171 s on the two round-robin shards: one of them holds
`slow-route-idle-timeout`, `terminal-socket` and `rust-runtime-qualification`.
The same per-file times give 118 s and 118 s on the two weighted shards, and
57 s to 61 s on four. Those are sums of measured file times under the new
partition, not a measured weighted run.
`scripts/tests/weighted-shard.unit.test.ts` pins the partition for the current
file set: every file in one shard, the same partition on a second call and on a
reversed file list, and, for 2 to 8 shards, a spread of no more than the heaviest
file and no shard more than 5% above the mean.

Two things this does **not** buy, so do not read more into it:

- The partition is stable for a given file set and weight table, not across them.
  Adding a file or changing a weight moves files between shards, and so changes
  their companions once.
- Determinism is not immunity. It makes a leak reproducible; it does not stop
  one. Detection is [the randomized-order nightly](#randomized-order)'s job, and
  a soak of 48 shard runs across six partitions (two round-robin, four rotated)
  came back 0 fail — the class is not currently manifesting, which is the
  evidence for taking this option over unsharding the lane.

If the nightly's unisolated lane does go red on cross-file leakage, the
escalation is to unshard `api-integration` and run it whole in its own CI job the
way the frontend lane does — correct by construction, at 85.3s on the critical
path instead of 29.9s.

The plain `test:integration` run meets the same rule with the same weights: the
same commit gives the same files in the same workers and the same order inside
each worker (path order, which Bun keeps; the contract test pins it), and a
worker of width N holds the files of CI shard i/N, so `MANGO_TEST_WORKERS=2`
reproduces a two-shard CI split. The split changes every file's companions once.
Eight runs of the weighted worker lane (three measured, five more as a soak) had
no failure and ran the same 1,309 cases as the round-robin lane. If a weighted
run fails where a round-robin run passes, the cause is a leak the old companions
hid. Report it with the files that shared the worker or shard, and put the lane
back on `--shard` by removing its entry from `LANE_WEIGHTS` while the leak is
fixed (`scripts/run-weighted-shard.ts` leaves a lane without weights on Bun's
split).

#### Balancing workers by tracked weights

Bun's `--shard=i/N` gives file `k` of the sorted list to shard `k % N + 1`, so the
heaviest files can land together by accident of their names. In the root lane
they did: `run-tests-watchdog`, `check-cache`, `supervision-fixtures`,
`import-cycles`, `exec-process-tree`, `test-workers-process`, `capture-process`
and `native-build-command` all sorted into shard 1, which held 217.0 s in the
median run while the other three held 39.4 s, 46.4 s and 59.5 s. The root and API
integration lanes now balance by weights that are source:

- `scripts/lib/test-lane-weights.ts` lists each file that took 3 s or more with
  its time in seconds, read from the per-file `<testsuite time>` of a lane
  report, rounded to the nearest second below 10 s and to the nearest 5 s from
  10 s up. An unlisted file weighs 1.
- The runner sorts the lane's files by weight, heaviest first (ties by path), and
  gives each to the worker with the least weight so far (ties to the lowest
  index). Each worker's files run in path order and arrive as `./path` arguments
  in place of the lane directory. The partition is a pure function of the file
  list and the manifest, so every machine and every run derives the same one from
  the same commit (`partitionByWeight` in `scripts/lib/test-workers.ts`). Paths
  compare by code unit, never by locale.
- A `./`-prefixed argument selects its file and nothing else. A bare argument is
  a substring filter, so `a.test.ts` would also run `a.test.tsx`.
  `test-workers-shard-contract.unit.test.ts` runs real Bun to pin that, a path
  prefix selecting nothing, and Bun running the given files in the order given.
- The census is unchanged: the files in the reports must equal the files the lane
  owns, each in one report. The list is the one the runner already built with
  `discoverTestFiles` plus `alsoRuns`. A file that `bun test scripts` would select
  and the list lacks is run by no worker, and `root-lane-workers.unit.test.ts`
  fails on it before the lane does.
- These keep their commands: one worker (the serial command), a selected run
  (`--changed` or a name filter, one process), Windows at one worker (the serial
  command, the default except for the root lane) and the API unit lane (`--shard`).
  Windows at two or more workers splits by `WINDOWS_LANE_WEIGHTS`, and a lane without
  an entry there uses its `LANE_WEIGHTS` table. CI's shards of the api-integration lane
  split by the same weights: `test:coverage:integration` runs through
  `scripts/run-weighted-shard.ts`, which swaps `--shard=i/N` and the lane directory for
  that shard's `./path` files (and fails on a malformed `--shard` instead of running the
  lane whole). The other coverage scripts stay on `--shard`, with Bun's timings.
- No test asserts a timing. `test-lane-weights.unit.test.ts` checks that every
  listed path is a file the lane owns, each weight is an integer above 1, the keys
  are in path order, the split is the same whatever order the files arrive in, and
  no worker is empty (a worker with no file argument would run the whole lane).
  A stale weight costs balance and nothing else.

To refresh the weights, run the lane three times, average each file's
`<testsuite time>` in `.mango/artifacts/test-workers/<lane>.xml`, round as above
and keep the keys sorted. A refresh is manual and nothing automates it or flags a
stale table: `test-lane-weights.unit.test.ts` pins only that listed paths exist,
and `weighted-shard.unit.test.ts` pins the balance the table gives the current file
set. A file added since the last refresh weighs 1 until someone lists it.

One weight is conditional and a refresh from CI JUnit must not erase it:
`POWERSHELL_HOST_WEIGHTS` in `test-lane-weights.ts` weighs
`install-ps1-layout.unit.test.ts` (75) in the root lane, and only on a POSIX host
with `powershell.exe` on PATH, the condition the file itself skips on. That file
drives a real Windows PowerShell through WSL interop (70 to 98 s locally) and skips in
milliseconds on CI, so a CI report cannot say what it costs and the CI tables do not
list it. `laneSpec` detects the host once (`detectHostFacts`) and hands it to
`laneWeights`; without PowerShell the root spec's weights are the CI table itself, so
CI's plan is unchanged (`test-workers.unit.test.ts` pins it). Refresh that entry from
a run on a WSL host, in the same units as the table.

Measured on a 28-CPU host shared with other work (load average 4 to 25 at the
start of a run), median of three runs, each lane run directly:
`bun ./scripts/run-test-workers.ts --lane=root -- bun test --timeout 15000
scripts` and `bun ../../scripts/run-test-workers.ts --lane=api-integration -- bun
test --timeout 15000 tests/integration` from `apps/api`.

| Lane            | Split           | Workers | Wall (median) | Slowest and fastest worker (median run) | Cases |
| --------------- | --------------- | ------- | ------------- | --------------------------------------- | ----- |
| root            | `--shard` (old) | 4       | 217.2 s       | 217.0 s and 39.4 s                      | 6,218 |
| root            | weights         | 4       | 104.9 s       | 104.7 s and 88.8 s                      | 6,263 |
| root            | weights         | 6       | 76.5 s        | 76.4 s and 61.4 s                       | 6,263 |
| api-integration | `--shard` (old) | 4       | 79.4 s        | 79.3 s and 25.7 s                       | 1,309 |
| api-integration | weights         | 4       | 63.7 s        | 63.6 s and 53.7 s                       | 1,309 |

The root lane runs 45 more cases after the change, from the tests of the
partition and the manifest; the other 316 files report the same cases and
outcomes. The api-integration reports are identical case for case, 0 failed. Six
root workers beat four by 27%. The rule used for the API unit lane is to move off
four only for a width at least 10% faster with equal reports, so the root lane
takes the runner's default of six, still capped at half the cores. A split cannot
go below its heaviest file: `check-cache` and `run-tests-watchdog` weigh 35 each
in the root lane, `terminal-socket` and `rust-runtime-qualification` 25 each in
api-integration.

#### Merging is not concatenation

Bun's per-file `LF:`/`FNF:` are _run-dependent_: a source
file a shard loaded but never exercised reports every line as coverable, while
the same file under a shard that ran its code reports the collapsed set lazy
parsing leaves behind. On `apps/shared` at `--shard=i/3`,
`src/errors/negotiation.ts` is `LF:208 LH:0` in two shards and `LF:98 LH:92` in
the third. Union the `DA:` lines and the denominator inflates — 15,303 coverable
lines against the unsharded 14,740, reporting **94.26% where the truth is
97.86%**, a coverage regression that never happened.

So `scripts/qa-gate/merge-lcov-shards.ts` takes each file's coverable-line shape
from the shard record that covered the most of it, marks a line covered if any
shard hit it, and keeps a positive-hit line that only exists on a non-shape
record (a lazily parsed region another shard exercised). Zero-hit padding from
those other records stays out so the denominator does not inflate. Same corpus:
**97.86% lines against 97.86%**.

What the merge cannot make exact is **function** coverage. When the reports
carry `FN:`/`FNDA:` records the merge unions them by function identity (a
function hit in two shards counts once), but Bun emits only the `FNF:`/`FNH:`
totals (checked on 1.4.2 against every shard artifact of a CI run), so for its
LCOV the union of hit functions is not recoverable; the merge reports the best
shard's count, clamped to the total, which is a lower bound. **Function coverage
for the sharded workspaces (api, shared) is therefore a lower bound until Bun
emits `FN:` records.** It never sums the shards' totals, so a function is not
double-counted. Measured on
`apps/runtime` against its own unsharded run:

| Shards | Lines   | Functions |
| ------ | ------- | --------- |
| 2      | −0.47pp | −1.60pp   |
| 4      | −0.55pp | −2.00pp   |
| 8      | −0.54pp | −2.52pp   |

Line drift is bounded and effectively flat past two shards. Function drift grows
with N, because the more shards a file spreads across, the further the best
single shard sits from the union. Only line coverage reaches the QA verdict
(`scripts/qa-gate/render/verdict.ts`, 0.1pp epsilon), so the function number is
a table entry rather than a signal.

This approximation is also why the frontend lane refuses to shard at all: its
coverage carries an enforced gate (see [Coverage](#coverage)), and a gate on a
number the merge can only approximate would drift with the shard count rather
than with the tests. Its single whole-run LCOV rides the same merge machinery
as a one-input degenerate case — a copy.

The merge is also strict about what it is given. Which job directories owe a
workspace a report comes from the lane registry (`expectedLcovShards` in
`scripts/ci/merge-test-shards.ts`): a sharded workspace expects one from every
numbered shard, the frontend one from `test-shard-frontend` alone. A missing,
unreadable, empty or truncated report fails that workspace's merge naming the
shard, deletes any earlier merged file, and reaches the QA envelope as
`unavailable` with that reason — never a lower complete-looking number. The
merge is order-independent: the same set of shard reports writes the same bytes
in any order. The same rule holds one level down: if an api lane fails and
leaves no slice (it could not start, crashed or was killed),
`scripts/ci/run-workspace-coverage.ts` names the missing slice and stages no
partial LCOV, and the frontend floor check
(`scripts/qa-gate/enforce-coverage-thresholds.ts`) fails on a missing, empty or
truncated frontend report instead of enforcing floors against it. A shard whose
slice holds no file from a workspace writes no LCOV at all (Bun 1.4.2 writes none
for a zero-file shard), so it now fails the merge as a missing report; every
workspace has far more test files than shards, so that does not occur today. A shard report carries no commit stamp, so staleness is not
detectable per shard; the fragment-level `sourceSha` check catches a fragment
from another commit.

> **One transitional report.** The PR QA report compares a head against a
> `main` baseline. The first PRs after sharding landed compare a sharded head
> against a pre-shard baseline and show a one-time `line coverage −0.54pp`.
> Once `main` has a sharded baseline, both sides are sharded and the delta is
> real signal again. A drop after that is a drop.

#### JUnit, and the one thing it cannot carry

Every lane writes JUnit to `.mango/artifacts/junit/<lane>.xml`, and
`scripts/qa-gate/junit-results.ts` counts `<testcase>` elements out of the
test-job directories. Counts come from the elements rather than the
`<testsuites>` header because header conventions differ across runners — Bun
emits `tests`/`assertions`/`failures`/`skipped` and nests a `<testsuite>` once
per `describe`, so summing headers double-counts. A `<testcase>` is a leaf.

Unhandled errors are the exception. An error raised between tests prints a
`# Unhandled error between tests` block and a `N error` summary line and exits
1, while the JUnit report reads `failures="0"` with no failing `<testcase>`
(measured on 1.4.0-canary.1, re-verified on 1.4.2). So the failure class in
[Unhandled Errors With Green Test Counts](#unhandled-errors-with-green-test-counts)
exists only in the log, and each test job — the shards and the frontend job
alike — extracts it with `scripts/qa-gate/unhandled-errors.ts` before the log
leaves the job. If you ever replace that with a structured source, check the
reporter first rather than assuming the XML grew an `errors` count.

A missing log is not a clean run. The extractor exits 1 naming the path instead
of printing `{"errors":0}`, and it writes to a temp name first, so a failed
extraction leaves no `unhandled-errors.json` to upload (the step is skipped only
when the test step itself never started, where the job is already red). The
merge job reads an absent, empty or malformed file as unknown: that shard is
listed in the summary's `unhandledErrorsUnavailable` with the path and expected
shape, the merge exits 1 after still emitting the summary and every shard's own
exit code, and the QA fragment marks the suite `partial` (a lower bound) instead
of reporting zero unhandled errors.

> `scripts/test.ts` clears `.mango/artifacts/junit/` before any lane starts, so a
> lane that did not run this time cannot contribute last run's counts, and leaves
> an empty directory for the readers that treat a missing one as lost evidence.
> Bun 1.5.0 creates the missing parent directories of `--reporter-outfile` and
> `--timings` itself (checked on Linux and Windows; 1.4.2 did not, and exited 0
> with `JUnitReportFailed`). The QA collector treats a configured lane
> with no JUnit file across the shard set as `parseMiss`, so a missing report
> cannot become a green suite of zero tests. Bun's `file` attribute is
> workspace-relative; failed-file counts are per lane so `apps/api` and
> `apps/shared` files with the same relative path stay distinct.

#### Per-lane results and what makes a lane `partial`

The QA report carries one result per lane (`root`, `api-unit`,
`api-integration`, `shared`, `frontend`), rolled up per component and for the
repository, not one number per workspace. The two API lanes stay separate
because they run under opposite isolation settings and fail for different
reasons. The pieces live in `scripts/qa-gate/results/`; they only read the JUnit
reports and `shard-meta.json` receipts the run already wrote, and never run a
test.

- **Expected job set.** It comes from the lane registry and the workflow's shard
  count (`collect-test-metrics.ts <summary> <shards-dir> <shard-count>`): the
  numbered shards carry every sharded lane, each unsharded lane has its own
  `test-shard-<lane>` job. Listing the directories that exist would hide a job
  that died before its upload step.
- **`partial`, never a smaller total.** A lane is `measured` only when every
  expected job delivered a whole JUnit report and a process receipt that is not
  a watchdog kill (exit 124). A missing report, a report cut off (no closing
  `</testsuites>`, or a `tests` header that disagrees with the cases), a missing
  receipt or a timeout makes it `partial`: the counts are a lower bound and the
  report shows `≥`. A lane with nothing readable is `unavailable`, never zero.
  Bun writes no report for an empty `--shard` slice, so a missing report is
  treated as lost; every sharded lane has far more files than shards.
- **Retries.** The current pipeline never puts two runs of a test into one
  report: `scripts/test.ts` clears the JUnit directory on every start, so a
  watchdog retry leaves only the final attempt, and Bun's per-test `retry`
  option reports one passing case with no trace of the earlier failure. What the
  fold does guarantee is that a test seen in more than one report (a duplicated
  artifact, another runner) counts once, keyed on file, class, title and line;
  the later run wins, and an earlier failure it no longer has is kept as
  `recovered` with its message. Rows that share all four inside one report
  (`it.each` with a fixed title) are never collapsed.
- **Hang retried.** The watchdog records `attempts` in `shard-meta.json`. A hang
  that a clean second attempt recovered still exits 0, so the lane row carries a
  `note: N shard(s) ran twice` instead of reading as a first-try pass. It does not
  change the lane's state or the verdict.
- **Non-zero exits.** `shard-meta.json` is per job, not per lane, so a non-zero
  exit cannot be pinned on one lane; the lane row shows it and the suite-level
  verdict fails on it.

The verdict policy is `scripts/qa-gate/policy/`: `pass` only when nothing
regressed and every head metric is fully measured, `fail` for a concrete
regression, `incomplete` for missing, partial or stale evidence or a partial
base. `scripts/qa-gate/policy/verdict.unit.test.ts` is its truth table.

### Randomized order

`randomized-order-nightly.yml` runs four lanes under
`--randomize --seed=<run number>` every night. It exists for the one class the
merge gate cannot see: a test that passes only because of what the file before it
left behind, which is a live hazard here while `bun test` shares one module graph
across a lane's files.

`--randomize` shuffles **file order** as well as the tests inside each file —
verified, not assumed: three probe files run as `c, b, a` under seed 3 where
seeds 1 and 2 keep `a, b, c`. File order is the half that matters for leaked
`mock.module` registrations.

**The isolation setting decides which half of the hazard a lane can detect**,
which is why the matrix carries it per entry:

| Lane              | Invocation                                                | Detects                                                           |
| ----------------- | --------------------------------------------------------- | ----------------------------------------------------------------- |
| `api`             | `--parallel=1 --isolate=modules` over the whole workspace | order dependence _within_ a file, unrestored `globalThis` patches |
| `api-integration` | no `--parallel`, over `tests/integration`                 | _cross-file_ leakage                                              |
| `shared`          | `--parallel=1`                                            | order dependence within a file                                    |
| `frontend`        | as `api`, plus `--tsconfig-override=./tsconfig.test.json` | order dependence within a file, leaked DOM and `globalThis` state |

`--parallel=1` means "one worker, _isolated_" (see [Parallelism](#parallelism)),
so a fresh module graph per file is exactly what hides cross-file leakage. The
`api-integration` entry deliberately re-runs files the `api` entry already
covered, in the mode the merge gate actually uses — without it, the class this
workflow exists for had no detector anywhere in CI, which is how the sharded,
unisolated lane came to rely on a rotating partition for safety.

It is deliberately not merge-gating. A suite that fails weekly on a different
seed is a bug report; making it block merges teaches everyone to re-run CI, and
that habit outlasts the fix. `fail-fast: false` keeps one red lane from
cancelling the others' evidence. A failure logs its seed and uploads the run log
under `randomized-order-<lane>-seed-<n>`, because the order **is** the finding.
Each job's log opens with the exact command to reproduce its own lane; read what
ran before the failing file rather than the failing file itself.

Every lane runs under `scripts/ci/run-tests-watchdog.ts` with
`--retry-on-crash`, because [the isolate runner can hang](#the-isolate-runner-can-hang) and can also abort outright. A hang dies at
the watchdog's per-attempt bound rather than burning the step budget, and a
crash gets one same-seed retry so the rest of the lane's file list still runs.
Both are annotated `::warning` so an infra failure does not read as an ordering
finding — but neither is allowed to hide one. The watchdog scans the hung or
crashed attempt's log for Bun's inline `(fail)` lines, its `N fail` summary, and the
unhandled-error signal (`# Unhandled error between tests` / `N error(s)`)
that JUnit cannot carry, and reports non-zero when any is present even if the
retry came back clean: the retry proves the runner recovered, not that the
failures did not happen. A retried night keeps attempt 1 at
`run.log.attempt-1` and uploads it even when the step itself is green, since a
truncated attempt is exactly where the night's only finding may sit.

#### What it caught on its first run

The unisolated lane failed 4–5 tests on every seed tried (1, 2 and 3), in four
files that are green in the fixed order. All of them are one of three shapes,
and `--randomize` reaches all three because it reorders `it` blocks and
`describe` blocks _within_ a file as well as the files themselves:

| Shape                                                      | Files                                      | Symptom                                                        |
| ---------------------------------------------------------- | ------------------------------------------ | -------------------------------------------------------------- |
| Per-user rows written under one fixed user id              | `settings-agents`, `settings-app-settings` | a later test reads back an earlier test's persisted settings   |
| One fixture built in `beforeAll` and shared by every test  | `chat-todos`                               | the "empty list" test reads todos a sibling test wrote         |
| `beforeAll` seeding rows a **sibling `describe`** consumes | `settings-connectors`                      | `SQLITE_CONSTRAINT_FOREIGNKEY` → 500 on every persisting route |

The third is the least obvious and the most worth remembering: `beforeAll` runs
per `describe`, so a block that authenticates as a user another block seeded
only passes while the runner happens to schedule them in that order. Because
`PRAGMA foreign_keys = ON` is set unconditionally in `src/db/database.ts`, a
missing `user` row is a hard failure rather than a silent one.

The fixes are all "own your own state", never "truncate these tables": a fresh
identity per test, fixtures minted in `beforeEach` rather than `beforeAll`, and
each `describe` seeding exactly the identities it authenticates as. Namespacing
means a test that later writes a new table cannot reopen the hole; a truncation
list means it can.

Process-wide state is the exception, because no individual suite can own it.
`setupTestEnvironment()` reinstalls the canonical test config in **both**
`beforeEach` and `afterEach`: `beforeEach` alone leaves the last test's
`loadConfigForTest` override installed through the next file's module
evaluation and `beforeAll` hooks, which both run before any `beforeEach`. That
window is where an override reaches module-level state — it once dropped
`server.allowedOrigins` for a whole shard. Suite-local `afterEach` hooks run
before the preload-registered one, so a local teardown still sees its own
override: `describe` scopes unwind inner→outer, then the file's top-level hooks
run, then the preload's. `afterAll` is the other side of that: it runs _after_ the
preload's `afterEach`, so per-file teardown cannot read the last test's
override.

`afterEach` and `afterAll` hooks that share a scope run in registration order. A
hook that removes a directory must therefore be registered after the hook that
stops the children using it, and a helper that registers a removal
(`useSocketTestHome`, `useScratchDirs`, `useFixtureDirs`) is called below that hook.
`apps/api/tests/unit/support/hook-order.test.ts` runs real Bun and fails when a
Bun release changes any of these orders.

### Code Health

`bun run check` includes a repository-wide Knip scan. Change-scoped checks run it
when staged or changed files can affect dependencies, package exports, runtime or
test entrypoints, scripts, hooks, workflows, or workspace source. Run
`bun run code-health` directly while classifying a report.

A second pass, `bun run code-health:production`, runs Knip in strict production
mode. It reports dependency and resolution findings for the `!`-marked patterns
in `knip.json` and for entries inferred from workspace manifests. For example, it
flags a runtime import that resolves through a root devDependency when the
importing workspace has no runtime declaration for it. The default pass covers
unused exports.

Knip treats manifest exports as production entries by default. The API and shared
workspaces use `bun.entry` to mark the exported ChatGPT fake server and shared
test utilities as test entries. The default pass still scans them.

Files loaded by runtime discovery, process spawning, test configuration, or build
aliases belong in the narrowest `entry` list in `knip.json`. Do not hide them with
file ignores. A dependency may be ignored only when repository execution evidence
shows it is loaded outside a JavaScript or TypeScript import:

| Workspace | Dependency    | Execution evidence                                                      |
| --------- | ------------- | ----------------------------------------------------------------------- |
| root      | `jscpd`       | `scripts/qa-gate/collect/duplication.ts` spawns the installed CLI       |
| frontend  | `tailwindcss` | `apps/frontend/src/index.css` loads it through the CSS `@import` syntax |

## Browser Smoke

Playwright Chromium suite under `tests/browser-smoke/`. Covers the full auth flow against a live dev stack on `:3001` — one server serving both the API and the frontend.

```bash
bun run test:e2e:setup
bun run test --e2e
```

`bun run test:e2e:production` builds the production frontend (including React Compiler), then
runs the terminal prerequisite plus `grid-late-card-state.spec.ts` and
`motion-presets.spec.ts`. `playwright.production.config.ts` reuses the default config's
temporary home, shared authentication, terminal-first ordering and execution policy; it
starts the static hub with `bun apps/api/src/index.ts serve` from the repository root so
frontend discovery finds the built bundle. Both phases use the maintained command supervisor:
a build failure stops before Playwright, and cancellation settles the owned process tree.
Build and Playwright share the hosted ten-minute smoke step. This is narrow production rendering coverage; the default command still tests
the development stack.

The hosted browser workflow runs independent development and production legs with
`fail-fast: false`. Either failure fails the existing browser aggregate and both CI gates.
Production diagnostics use `playwright-results-production` and `playwright-report-production`,
while development keeps its existing artifact names. Both legs use the same Playwright image
and the Local runtime artifact from the current run.

Run `bun run test:e2e:setup` once on a new machine or whenever Playwright reports a missing Chromium binary. It wraps `bunx playwright install --with-deps chromium`, so it installs only the browser used by this suite and avoids `npx` commands.

CI runs both browser suites in a digest-pinned Playwright image on Ubuntu 26.04 x64. The
image supplies Chromium and its system dependencies. When the Playwright version changes in
`bun.lock`, update the image tag and digest in `.github/workflows/browser-smoke.yml`.

`playwright.config.ts` at the repo root starts the hub via `webServer` before running tests. In CI it enforces `workers: 1`, retries a failing test once, and uploads traces/screenshots on failure. `failOnFlakyTests` is on in CI, so a test that fails and then passes on its retry fails the run: the retry exists to capture a trace (`on-first-retry`), and the failure-gated uploads are what carry that trace out. `playwright.production.config.ts` inherits the setting.

The suite is hermetic. `playwright.config.ts` creates a fresh `<tmpdir>/mangostudio-smoke-<random>` directory per run and starts the hub with `HOME` (and `USERPROFILE`) pointing at it, so the database, uploads, checkpoints, `run/`, `logs/`, and the `config.toml` and `.env` the hub reads all live under `<tmpdir>/mangostudio-smoke-<random>/.mango` — nothing is read from or written to your real `~/.mango`. `MANGO_HOME` alone would not do this, because it moves only the runtime home. The hub's storage variables (`DATABASE_PATH`, `UPLOADS_DIR`, `MANGO_HOME`, and the rest) are pinned to the temporary home as well, so one exported in your shell cannot redirect the suite back to real data, and connector tokens go to a file secret store inside it instead of the OS keychain. The hub explicitly binds `127.0.0.1` (`API_HOST`) so the open-signup suite always uses IPv4 loopback, independently of config files and the normal `localhost` default. `CARGO_HOME` and `RUSTUP_HOME` keep their real values so the dev server's `cargo build` still finds your toolchain. The directory is removed when the run ends.

The suite never attaches to a hub that is already running, because that hub's home is whatever it was started with. A dev hub on `:3001` makes the run fail with "already used"; stop it first. The web server is also asked to shut down with `SIGTERM`, so the `bun run dev` → `bun ./scripts/dev.ts` → `bun run dev` → `bun run --watch` chain does not leave a hub listening on `:3001` afterwards. The dev runner stops that whole chain on `SIGTERM` or `SIGINT`. `scripts/tests/browser-smoke-hermetic.unit.test.ts` fails, naming the resolved path and the expected `<tmpdir>/mangostudio-smoke-<random>` shape, if the config ever resolves the hub's home to anywhere else. To inspect a run's data, export `MANGO_SMOKE_HOME=<tmpdir>/mangostudio-smoke-<name>` before the run: that directory is used as given and is not deleted.

The `terminal` project runs `terminal.spec.ts` before every other spec. A Local terminal needs the single-user-host attestation, and the hub withdraws it for the rest of its process once a second account connects (`auth-flow.spec.ts`, `two-tab-rename.spec.ts` and every `newSignedInContext` caller sign one up). The order is `teardown: 'chromium'` on the `terminal` project, not `dependencies: ['terminal']` on `chromium`: Playwright skips a project whose dependency failed, so a flaky terminal run used to report every other spec as skipped, while a teardown project runs after its setup project whether that passed or failed. A failed terminal spec now fails alone. Selecting `terminal.spec.ts` (or `--project=terminal`) also queues `chromium`, because a teardown project follows its setup project; add `--no-deps` to run the terminal spec alone. `scripts/tests/browser-smoke-hermetic.unit.test.ts` pins this shape and checks that every spec that signs up an account lands in the project that runs after `terminal`.

Shared helpers live in `tests/browser-smoke/support/`. A spec that depends on account settings, or must not share its chats, opens pages from `newSignedInContext(browser, label, run)` (`own-account.ts`), and `createBoundChat(page, title, { workdir, text })` (`chats.ts`) creates a chat with a working directory, so the folder picker stays closed.

The web server is `bun run dev --api`, which runs `cargo build -p mangostudio-runtime --locked` before the hub starts, because the hub launches Local as that binary. CI downloads the binary built once for the run instead, and `MANGOSTUDIO_RUNTIME_BINARY` makes `bun run dev` skip its own build (see [CI runtime binary](#ci-runtime-binary)).

Test scenarios (`tests/browser-smoke/auth-flow.spec.ts`):

1. `/login` page renders
2. `/signup` page renders
3. Sign up with a unique random email → lands in authenticated area
4. Logout → redirected to login
5. Log back in with same credentials → lands in authenticated area

| Lane            | Runner                  | Environment          |
| --------------- | ----------------------- | -------------------- |
| `browser-smoke` | `playwright` (Chromium) | real browser + stack |

## Binary Smoke

`scripts/test-build.ts` builds the standalone binary for a target platform, validates
packaging layout, and boots the binary on matching CI runners to exercise core HTTP routes
plus the Cursor deprecation refusal and ChatGPT connector validation.

```bash
PLATFORM=linux-x64 bun run scripts/test-build.ts
```

On Windows hosts, use `PLATFORM=windows-x64`. The CI `Smoke — Binary` workflow runs this
script across all six native platform runners.

PRs that change only standalone `scripts/tests/*.unit.test.ts` modules still
run the Test lane and can skip distribution, binary smoke, and container smoke.
The build and distribution checkouts omit those modules, so the shipped
artifacts and smoke harness cannot read them from the working tree. Shared test
support, the installer layout test, and the release-tag test remain available.
Source changes and mixed diffs select distribution. Main pushes and manual CI
runs always select it.

The runtime leg signs up a throwaway user, posts a Cursor connector with a fake API key, and
asserts the binary refuses it with `410` — Cursor is a deprecated provider, and the refusal
must hold in the shipped executable, not only where a picker hid the option. The response and
the server's stderr are still scanned for module-resolution failures such as
`Cannot find module` or `./642.js`, which is where a broken compiled binary shows itself. It
also completes a ChatGPT OAuth loopback sign-in against the fake ChatGPT auth/backend server,
then verifies the connector and model catalog. The smoke stays hermetic by pointing
`MANGO_CHATGPT_AUTH_BASE_URL` / `MANGO_CHATGPT_BASE_URL` at the fake ChatGPT server. ChatGPT
smoke tokens use `MANGO_SECRET_STORE_UNSAFE_FILE_FALLBACK_DIR` under the temporary smoke home
so the binary never writes fake tokens to the user's OS secret store. No real Cursor or
ChatGPT API calls are made.

The last step runs the compiled `mangostudio stop` against the hub the smoke started, in the same
`MANGO_HOME`. It fails unless `stop` exits 0 without a hard-kill notice (on Windows, `stop` asks
the hub to shut itself down and falls back to `TerminateProcess` with a printed notice; the
fallback still exits 0), the hub process exits 0 within 10 s, `server.json` is gone and a
connect to the smoke port is refused. `scripts/lib/binary-smoke-stop.ts` owns the checks;
`scripts/tests/binary-smoke-stop.unit.test.ts` drives the real `terminateHub` to keep the
notice match in step with the CLI's wording. If the step fails, the smoke's own cleanup still
stops the hub it spawned and nothing else.

The ChatGPT smoke needs callback port `1455`. When that port is already bound, the script
prints a skip message for the ChatGPT connector leg while keeping the rest of the binary
smoke active.

| Lane           | Runner          | Environment                       |
| -------------- | --------------- | --------------------------------- |
| `smoke-binary` | `test-build.ts` | compiled binary on native OS/arch |

## Workspace Scripts

### API

```bash
bun run --filter @mangostudio/api test:unit
bun run --filter @mangostudio/api test:integration
```

> **Local needs the runtime binary.** The hub launches Local as the Rust
> `mangostudio-runtime`, so every API test that reaches Local spawns it. Build it
> first with `cargo build -p mangostudio-runtime`, or point
> `MANGOSTUDIO_RUNTIME_BINARY` at one; without either, those tests fail with
> `RuntimeBinaryNotFoundError` and the build command — there is no TypeScript
> fallback. `tests/integration/services/local-rust-runtime.integration.test.ts`
> qualifies Local itself through the real connector: the `host` slot, the
> single-owner attestation, terminal revocation, reaping on disconnect, and a home
> the TypeScript runtime wrote. No API test imports the TypeScript runtime or
> spawns it by path; `runtime-module-allow-list.test.ts` fails the lane if one does.

> **The cached unit lane keys on the binary's content.** `test:unit` is a cached Turbo
> task. Turbo hashes the _path_ `MANGOSTUDIO_RUNTIME_BINARY` names (the task allows
> `MANGOSTUDIO_*`), never the file behind it, and a default `target/debug` build is not in
> the key at all, so a rebuilt or replaced runtime used to replay the pass recorded against
> the old one. `bun run test` now takes the SHA-256 of the binary the tests spawn once,
> before Turbo starts, and exports it as `MANGOSTUDIO_RUNTIME_BINARY_SHA256`: replacing the
> bytes is a cache miss, an unchanged binary is a hit, and neither the path nor the mtime
> counts. The binary is the one `MANGOSTUDIO_RUNTIME_BINARY` names (a relative path from
> `apps/api`, where the tests run), otherwise the newest of `target/debug` and
> `target/release` under `CARGO_TARGET_DIR`, debug on a tie — the resolution
> `resolveRustRuntimeBinary` and the hub share, pinned by
> `scripts/tests/runtime-binary-digest.unit.test.ts`. With no binary the variable is left
> out and the tests skip or fail with their own message. The hub never reads it, so
> `apps/api/src/lib/config.ts` is untouched. The allowlist is shared by every `test:unit`
> task in the same Turbo run, so a new runtime build also re-runs the frontend and shared
> unit tests. `bun run test` is the supported entry: a direct `turbo run test:unit` skips
> `scripts/test.ts` and gets no digest, no worse than before.

> **Run API tests from the workspace.** `apps/api/bunfig.toml` declares the test
> preload, and Bun resolves `bunfig.toml` relative to the current directory. Running
> `bun test apps/api/...` from the repo root silently skips the preload — so always use
> `bun run --filter @mangostudio/api test:unit` / `test:integration` from the root.
> These scripts also provide the throwaway home described below. When the preload is skipped,
> the config layer falls back to
> an isolated in-memory sandbox (never the real `~/.mango`) and the harness throws an
> actionable error, so a wrong-directory run fails loudly instead of corrupting data.

### Hermetic home

The API unit and integration lanes run on a throwaway home. Code under test derives
`~/.mango`, `~/.claude`, `~/.ssh` and its shell profiles from `homedir()`, and Bun honours
`HOME` only when a process **starts** — a runtime assignment to `process.env.HOME` is ignored,
so a preload or a test cannot redirect it. The `test:unit`, `test:integration` and
`test:coverage:*` scripts of `apps/api` therefore start `bun test` through
`scripts/with-test-home.ts`, which creates a fresh `<tmpdir>/mangostudio-test-home-<random>`,
starts the tests with `HOME` (and `USERPROFILE`) pointing at it, and removes it when the run
ends. `test:unit` and `test:integration` reach it through the
[worker runner](#api-unit-workers), which starts every worker through the
launcher, so each worker has a home of its own. That covers `bun run test`, the CI shards behind the watchdog, the coverage
orchestrator and a direct `bun run test:unit` from `apps/api`; the nightly randomized-order
workflow wraps its `bun test` the same way. So do the other CI entry points that start API
tests: the real-binary qualification (`scripts/ci/rust-lanes.ts qualify`) and the container
smoke (`scripts/release/smoke-container-pairing.sh`, which prepares the image with the real
environment and starts only the suite under the launcher with `--keep-build-version`, so the
mounted release runtime still matches the hub's `VERSION`; the suite gets the real `XDG_DATA_HOME`,
`XDG_CONFIG_HOME`, `XDG_RUNTIME_DIR` and `DOCKER_CONFIG` back so a rootless engine finds its image
store and session).
`scripts/tests/api-lanes-hermetic.unit.test.ts` fails a new workflow or CI script that starts
them bare.

`fixtureHomeEnv()` also pins `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_STATE_HOME` and
`XDG_CACHE_HOME` below the temporary home, and uses that private home itself for
`XDG_RUNTIME_DIR`. `XDG_CONFIG_DIRS` and `XDG_DATA_DIRS` each contain one private
search root. `APPDATA` and `LOCALAPPDATA` point to private `AppData/Roaming` and
`AppData/Local` directories for Windows consumers. The managed `__serve` fixtures
use this same helper after copying the parent environment.

Linux tools can use the XDG roots directly. macOS tools may use XDG overrides or
`HOME/Library`; both stay private. On Windows, `USERPROFILE` redirects `homedir()`
and the explicit AppData roots cover environment-based native consumers. These
are environment overrides, not a filesystem sandbox for arbitrary tools or OS
known-folder APIs. Toolchain locations remain explicitly shared as listed below.
The subprocess regression in `scripts/tests/temporary-home-env.unit.test.ts`
supplies only disposable inherited roots, writes through each effective root and
checks that the external directory stays empty on the native host. It does not
invoke `gh` or establish a cause for the earlier macOS incident; process ownership
and cleanup remain separate requirements.

What the launcher sets, besides the home:

- `CARGO_HOME`, `RUSTUP_HOME`, `BUN_INSTALL` and `BUN_INSTALL_CACHE_DIR` keep their real
  values (an exported one wins), so a moved home does not hide the toolchain or make Bun
  re-download its cache. `MANGOSTUDIO_RUNTIME_BINARY` and other inherited variables outside the standard
  home/storage roots pass through untouched.
- `GIT_CONFIG_GLOBAL` names a global Git config the launcher writes inside the home. It carries
  only `gc.auto=0`, `maintenance.auto=false` and `core.fsmonitor=false`, so Git never leaves a
  detached process holding a fixture repository after a request, and the developer's
  signing policy, identity and `core.hooksPath` never reach the fixture repositories the tests
  build. The launcher leaves the system config on (no `GIT_CONFIG_NOSYSTEM`): the runtime's Git
  does not receive that variable, and the parity tests need test-spawned and runtime-spawned Git
  to read the same configuration. A fixture that builds its own `env` for `git` must forward it
  (`tests/support/git-fixture-env.ts`), or Git falls back to the real `~/.gitconfig`.
  `initFixtureRepository` and `runFixtureGit` (`tests/support/git-repository.ts`) do that and also
  pin identity, signing, hooks and line endings in the repository, for the Git the routes run.
- API tests remove recursive temp directories with `removeFixtureDir` / `removeFixtureDirSync`
  (`tests/support/remove-fixture-dir.ts`), which retry Windows `EBUSY`/`EPERM`/`ENOTEMPTY` with a
  bound and name the role, path and errno. `useFixtureDirs(role)` in the same file makes the
  directories and removes them that way after each test, or after the file with `'all'`.
  `fixture-teardown-policy.test.ts` fails on any other recursive `rm`/`rmSync` in
  `apps/api/tests`.
- `MANGOSTUDIO_REAL_HOME` carries the launcher's original home. The API preload aborts the lane
  with the received and expected values when `homedir()` still equals it, which is how a
  launcher whose `HOME` did not take effect is caught before the first test. A run without the
  variable is a bare `bun test` and is aborted too, unless its home has the test-home shape.
- `VERSION` is removed. A release build stamps it and `getVersion()` reads it from the environment,
  so a value left exported after building a release hub would turn every lane into a release-build
  run: the hub refuses the source-built Local runtime as another release, and doctor reports drift
  against its fixture runtime. A test that needs a release version sets `process.env.VERSION`
  itself and restores it. A bare `bun test` keeps the inherited value, which the release smoke jobs
  rely on.

A bare `bun test` from `apps/api` bypasses the launcher, and the preload refuses it: `os.homedir()`
ignores a runtime `process.env.HOME`, so the preload cannot redirect the home and aborts with the
received home and the launcher to use instead of writing to your real `~/.mango`. It accepts a run
whose `MANGOSTUDIO_REAL_HOME` is set (the launcher), or whose `homedir()` already is a
`mangostudio-test-home-*` directory; an exported `MANGO_HOME` inside the real `~/.mango` is refused
too. There is no opt-out. Use the package scripts. To select one file, run the launcher from the API workspace so the preload
and disposable home both apply:

```bash
(cd apps/api && bun ../../scripts/with-test-home.ts bun test --timeout 15000 tests/unit/services/preload-smoke.test.ts)
```

`scripts/tests/api-lanes-hermetic.unit.test.ts` fails, naming the resolved
`homedir()` and the expected `<tmpdir>/mangostudio-test-home-<random>` shape, if an API lane
script stops going through it. The launcher reuses the guarded create/shape-check/delete of
`scripts/lib/temp-home.ts`, which the browser-smoke home is built on: it only ever deletes a
direct child of the OS temp directory with the expected name and refuses `..` segments. A run
killed with `SIGKILL` cannot clean up and leaves its directory in the OS temp directory.

The launcher also gives the tests a temp directory of their own. It creates
`<tmpdir>/mangostudio-test-tmp-<random>`, points `TMPDIR`, `TMP` and `TEMP` at it, puts the
test home inside it (so the home is still a direct child of the temp directory the tests see),
and removes it when the run ends. A run that exits 0 but left anything else in it fails with
exit code 1 and a message naming each entry, such as
`with-test-home: tests left 1 entry in their temp directory … | expected: none | received: skill-diag-a1b2c3`.
A run that already failed keeps its own exit code and still lists the leftovers. This covers
the root-scripts lane too, because the worker runner starts every root and API worker through
the launcher. Nothing in `/tmp` outlives a lane, and a test that forgets its cleanup fails its
lane instead of filling the machine over days.

In a scripts test, make temporary directories through `useScratchDirs()` from
`scripts/tests/support/scratch-dirs.ts` (API tests have `useFixtureDirs`, above): it
removes them after each test, or after the file with `useScratchDirs('all')`. Build a file-wide fixture in `beforeAll`, not while the file is
collected. `afterAll` does not run for a file whose tests are all filtered out
(`--test-name-pattern`), which is how the nested runner in
`scripts/tests/supervision-fixtures.unit.test.ts` leaked a fixture per file per run. A process a
test spawns that deliberately keeps its scratch directory when it fails (the benchmarks do)
gets `TMPDIR` pointed at a directory the test removes.

The frontend, shared, protocol and root-scripts lanes were checked with a `node:fs` spy and
do not read or write the real home (only `lstat` ancestor walks of the home directory itself
in the path-containment tests), so they are not behind the launcher.

### Environment-gated suites

Some API integration suites need something the machine may not have and skip themselves
rather than fail. Git and sshd suites probe for their tool; the container transport suite
needs more than a tool, so it is told what to use:

```bash
cd apps/api
MANGO_CONTAINER_E2E_IMAGE=mango-container-smoke:test \
MANGO_CONTAINER_E2E_RUNTIME=/abs/path/to/mangostudio-runtime \
bun ../../scripts/with-test-home.ts bun test --timeout 15000 tests/integration/services/connect-container-runtime.integration.test.ts
```

A compiled Linux runtime binary matching the image's libc is the part a checkout does not
have. Build one with `bun run build:runtime --platform linux-x64 --zig` (or `linux-x64-musl`;
the binary lands in `.mango/runtime/<platform>/`), and use an image that satisfies the three requirements in
[hub-runtime.md](../architecture/hub-runtime.md#what-an-image-has-to-provide) — for musl that
means `alpine:3` plus `apk add --no-cache bash libstdc++`. `MANGO_CONTAINER_E2E_ENGINE=podman`
runs the same suite against podman.

CI does not compile a second copy: the `Smoke — Container` job consumes the Linux runtime
binaries the distribution lane already built, so the suite runs against release bytes.

The real-sshd cases of `connect-ssh-runtime.integration.test.ts`,
`machine-onboarding.integration.test.ts` and `ssh-runtime-push.integration.test.ts` skip on a
machine whose `localhost` sshd does not already trust the caller. `MANGOSTUDIO_SSH_FIXTURE=1`
makes each file start a throwaway sshd instead (`apps/api/tests/support/ssh-fixture.ts`; the
per-suite wiring — the switch, the config target, a command runner that trusts the fixture's
host key, the localhost probe — is `ssh-fixture-suite.ts`): a loopback-only
server on a free high port, run as the calling user with `UsePAM no`, a per-run host key and
client key, and a private `known_hosts`, all in one temp directory that `afterAll` removes. It
needs the `sshd` binary (`/usr/sbin/sshd`, found on `PATH`, or named by
`MANGOSTUDIO_SSHD_PATH`) but no service, no root and no change to `~/.ssh`. With the variable
set, a missing sshd, key login (and, for the connect suite, runtime binary) fails the file with
the cause rather than skipping. `test.yml` sets it for the API shards, so the shards that own
those files run their real-server cases on every CI run. macOS and Windows qualification legs
still skip them.

```bash
MANGOSTUDIO_SSH_FIXTURE=1 bun run --filter @mangostudio/api test:integration
```

API support lives in `apps/api/tests/support/`:

- `setup/test-environment.ts` — single source of truth for the test bootstrap (config,
  registration, migrations, and per-test config-file reset); used by the preload and harness
- `setup/preload.ts` — thin bunfig preload that delegates to `setupTestEnvironment()`
- `harness/create-api-test-app.ts` — wraps route plugins in a minimal Elysia app for `app.handle()` testing
- `harness/json-request.ts` — `jsonRequest(path, method, body?, headers?)` builds the request for `app.handle()`
- `factories/` — DB row factories (`insertTestUser`, `insertTestChat`, `insertTestExternalChat`,
  `insertTestMessage`)
- `providers/fake-agent-provider.ts` — `FakeAgentProvider` plays scripted agent turns, and
  `useProviderOverride()` registers a fake for one test and puts the real provider back
- `mocks/` — fake collaborators (secret store, etc.)

#### Test isolation

The bootstrap points the config singleton at an in-memory database and a managed temp
config file, never the developer's real `~/.mango`. The managed config file is wiped
between every test, so a config-file connector written by one test cannot leak into
another test's reads. Tests needing custom config call `loadConfigForTest({ ... })` in
their own `beforeEach`; it defaults to `:memory:` and the managed path.

### Frontend

```bash
bun run --filter @mangostudio/frontend test:unit
bun run --filter @mangostudio/frontend test:integration
bun run --filter @mangostudio/frontend test:coverage
```

Frontend support lives in `apps/frontend/tests/support/`:

- `setup/dom-setup.ts` and `setup/bun.setup.ts` — runtime bootstrap only, loaded
  as `bunfig.toml` `[test] preload` entries in that order
- `harness/render.tsx` — minimal render surface with providers
- `mocks/create-fetch-scenario.ts` — method-and-path fetch registry **for React hook tests only** (see scope below)
- `fixtures/` — `localEnvironment(overrides)` and `externalAgentDescriptor(overrides)`, complete valid entities a test narrows to the fields it turns on

#### Bun test runner facts

- **Coverage thresholds are enforced per file, not in total.** `bunfig.toml`'s
  `coverageThreshold` fails as soon as any one file misses the bar, so a suite
  with legitimately uncovered files cannot express a total-coverage gate
  through it. `scripts/qa-gate/enforce-coverage-thresholds.ts` reads the
  emitted LCOV back and compares floors from `scripts/lib/test-lanes.ts`
  against the suite's totals instead, chained after `test:coverage`.
- **happy-dom runs at `http://localhost:3001`** — where the API
  really listens in dev — so a relative request a scenario never registered
  opens a real socket instead of failing fast. `bun.setup.ts` installs a
  `fetch` that rejects immediately and names the unanswered request,
  reinstalled in `afterEach`.
- **`mockReset()` strips a mock's implementation** rather than restoring it
  (the opposite of Vitest); a mock built with `jest.fn(impl)` returns
  `undefined` after a reset. `mockClear()` is the one call that means the same
  thing in both runners.
- **Bun links a mocked module's whole namespace at import.** A `mock.module`
  factory returning fewer names than the real module throws a hard
  `SyntaxError: Export named 'x' not found` from whichever _other_ consumer
  imports it next — Vitest resolved lazily and let a partial factory pass
  unnoticed. Spread `const actual = await import(spec)` into any factory that
  does not cover the full module.
- **`mock.restore()` does not revert `mock.module()`.** It restores `mock()` /
  `spyOn` doubles and leaves module registrations installed for the rest of the
  process — in an unisolated lane, for every file scheduled after the one that
  registered them. `mock.module()` on an already-loaded module also _merges_
  into the live namespace rather than replacing it, so re-registering a
  hand-listed subset leaves the rest of the fake in place. The sanctioned way
  to fake a module is `const mockModule = moduleMockerFor(import.meta.dir)` from
  `support/mocks/module-mocks.ts`, then `mockModule(specifier, factory)` where
  `mock.module(specifier, factory)` stood. The first call for a module snapshots
  its whole real namespace; the global `afterEach` in `test-environment.ts`
  re-registers the snapshot of every module faked during that test. Nothing is
  listed by hand, so a new fake cannot leak by being forgotten. Two things follow:
  a fake installed in `beforeAll` or at module scope is gone after the first test
  (install it in `beforeEach`), and relative specifiers resolve against the
  `baseDir` you passed, not the calling support module (a bare `mock.module`
  resolves against the running test file). The drain is per test because a
  preload-registered `afterAll` fires once per process in the unisolated lane, not
  once per file.
  `unit/support/module-mock-guard.test.ts` fails, naming file and line, on any raw
  `mock.module(` under `apps/api/tests` outside that wrapper, and on any other use
  of `mock` in a file that imports it from `bun:test` beyond calling it or reading
  a member other than `module` (`mock['module']`, `const { module } = mock`,
  `const m = mock`, `export { mock }`, a namespace import's `ns.mock`, a dynamic
  `import('bun:test')`). If a restore fails, `restoreMockedModules` still attempts
  every pending id, keeps the failed ones pending, and throws an `AggregateError`
  naming each module id and its cause.
  Reproduce a leak on the pinned Bun (`packageManager` in `package.json`): a newer
  canary (1.4.5-canary.1) did not carry a raw `mock.module` into the next file in
  a plain `bun test`, so a leak proof run there passes for the wrong reason.
- **Never add a direct import of a mocked module to the bunfig preload.** The
  capture above has to run before any test installs a fake, which makes the
  preload look like its natural home. It is the one place it cannot go: mocking
  a module the preload imports _at top level_ re-evaluates that graph, producing
  a second `test-environment.ts` whose `initialized` flag is false, and every
  later `createApiTestApp` throws the not-initialized guard. Measured on Bun
  1.4.0 — importing `@google/genai` from the preload took `--randomize --seed=1`
  over `apps/api/tests/integration` from 36 failures to 605. Transitive
  reachability is not the trigger, and the rule is not "nothing the preload can
  reach": `test-environment.ts` already pulls `@google/genai`,
  `src/services/providers/gemini` and the openai modules in through
  `registerApplicationServices()`, and the connector suites mock all of them
  today. Import the capture from a support module test files pull in at module
  scope instead; module evaluation still precedes every hook in that file, so
  the capture is early enough in any file order.
- **Better Auth turns off origin, rate-limit and secret validation under
  `NODE_ENV=test`** (`bun test` sets it), so no `bun test` case can assert any
  of the three — the positive case passes while checking nothing and the
  negative case reads as a discovered vulnerability. `scripts/test-build.ts`
  spawns the compiled binary with `NODE_ENV=production` and is the only
  vehicle that can make that assertion.

### Shared

```bash
bun run --filter @mangostudio/shared test:unit
```

`shared` keeps runtime test utilities in `src/test-utils/`, but tests for that workspace live in `apps/shared/tests/unit/`.

## Writing Tests

### API Integration — with Typebox schema validation

```typescript
import { describe, expect, it } from 'bun:test';
import Type from 'typebox';
import Value from 'typebox/value';
import { settingsRoutes } from '../../../src/routes/settings';
import { createApiTestApp } from '../../support/harness/create-api-test-app';

// Route plugin uses .group('/settings', ...) — no /api prefix in tests
const app = createApiTestApp(settingsRoutes);

const ResponseSchema = Type.Object({
  configured: Type.Boolean(),
  status: Type.Union([Type.Literal('idle'), Type.Literal('ready'), Type.Literal('error')]),
  allModels: Type.Array(Type.Any()),
});

describe('settingsRoutes', () => {
  it('validates response shape with Typebox', async () => {
    const response = await app.handle(new Request('http://localhost/settings/models/gemini'));
    expect(response.status).toBe(200);

    const payload = await response.json();
    expect(Value.Check(ResponseSchema, payload)).toBe(true);
  });
});
```

> **Important**: route plugins use `.group('/path', ...)` without the `/api` prefix. That prefix is added in `app.ts` via `new Elysia({ prefix: '/api' })`. Test URLs must use the plugin's own group path.

### API Unit Example

```typescript
import { describe, expect, it } from 'bun:test';
import {
  InvalidGeminiApiKeyError,
  validateGeminiApiKey,
} from '../../../src/services/providers/gemini/secret';

describe('validateGeminiApiKey', () => {
  it('rejects the key when Gemini answers 401', async () => {
    const fakeRejectingFetch = () => Promise.resolve(new Response('{}', { status: 401 }));

    await expect(validateGeminiApiKey('bad-key', fakeRejectingFetch)).rejects.toBeInstanceOf(
      InvalidGeminiApiKeyError
    );
  });
});
```

### Frontend Integration — React hook tests (use fetch mock)

`create-fetch-scenario.ts` is scoped to **React hook tests** in happy-dom — hooks that call `fetch` via Eden Treaty and cannot access the Elysia app directly. Do not use it for API contract tests.

```tsx
import { render, screen } from '../../support/harness/render';
import { installFetchScenario } from '../../support/mocks/create-fetch-scenario';

const fetchScenario = installFetchScenario();

it('reports a missing key', async () => {
  fetchScenario.respondWithJson('GET', '/api/settings/secrets/gemini', {
    body: { configured: false, source: 'none' },
  });

  render(<SettingsPage {...props} />);
  await screen.findByText('Not Configured');
});
```

`installFetchScenario()` installs the scenario before each test of the scope that calls it and restores it afterwards, which also drops the test's responses. Register responses in the test or in a `beforeEach`, never at module level. Use `createFetchScenario()` directly only when a test needs `fetch` untouched until a given moment.

## Support Rules

- Do not add empty `support` subfolders for symmetry.
- Keep helpers local to a test file unless they remove duplication across multiple files.
- Prefer one explicit harness over layered abstractions.
- Keep mocks focused on real request or dependency seams.
- For API contract validation, use `Value.Check` with an inline Typebox schema — this catches breaking response shape changes immediately.

## Module Tests (API)

API domain modules place tests under the workspace-level `tests/` directory:

```
apps/api/tests/
  unit/modules/<module-name>/         # Unit tests for application services
  integration/modules/<module-name>/  # Integration tests using createApiTestApp
```

Module integration tests use `createApiTestApp` with the module's HTTP route
plugin (e.g., `createApiTestApp(chatRoutes)`). Test URLs must use the plugin's
own group path (no `/api` prefix — that is added in `app.ts`).

## Continuation / Provider Test Matrix

Refer to `docs/architecture/continuation.md` and `docs/providers/development.md` for the
architecture and development guide. The test matrix covers three layers:

### Decision engine (`continuation.test.ts`)

Pure-function tests in `apps/api/tests/unit/services/providers/continuation.test.ts`:

| Test                     | What it validates                                                                                  |
| ------------------------ | -------------------------------------------------------------------------------------------------- |
| Envelope parse/serialise | Round-trip identity, null/undefined/malformed, schema version, mode validation, cursor requirement |
| Envelope validation      | Provider/model/system prompt/toolset mismatch detection                                            |
| `decideContinuation`     | `continue_with_cursor`, `degrade_to_replay`, `start_replay` decisions                              |
| `decideTurnPersistence`  | Durable cursor persisted, stateless-loop filtered                                                  |
| Provider switch          | OpenAI→Gemini first turn degrades, Gemini cursor on second                                         |

### Replay builders (`replay-builder.test.ts`)

Tests in `apps/api/tests/unit/services/providers/replay-builder.test.ts`:

- Each provider's replay format (OpenAI, Gemini, OpenAI-compatible)
- Text-only, tool-call-only, mixed content
- Empty history and backward-compatible plain text

### Provider-specific cursor-loss handling

Each provider stream test must cover:

- First turn with no cursor → full replay
- Cursor continuation → minimal input
- Cursor loss (no tool results) → retry with replay
- Cursor loss (with tool results) → abort with `tool_result_cursor_loss`

---

## Coverage

Coverage reports are written under `.mango/artifacts/coverage/`, one directory
per workspace; the frontend's LCOV lands at
`.mango/artifacts/coverage/frontend/lcov.info`:

```bash
bun run --filter @mangostudio/frontend test:coverage
```

**The frontend carries total-coverage floors** — lines 81 / functions 76 /
statements 81 / branches 53, measured 2026-08-21 at 82.35 / 77.53 / 82.39 /
54.45 over the full 167-file suite and floored with ~1pt of headroom for
run-to-run LCOV jitter. (These are Bun-instrumentation numbers; the retired
istanbul 70/60/64/72 are not comparable.) The floors live in
`scripts/lib/test-lanes.ts` and are enforced by
`scripts/qa-gate/enforce-coverage-thresholds.ts`, chained inside
`test:coverage` itself, so a miss fails the same invocation CI watches — lines
and functions read from the LCOV, statements and branches derived from the
sources by `coverage-summary.ts`.

> **Why not `bunfig.toml`'s `coverageThreshold`?** Measured on Bun 1.4.0 and
> re-verified on 1.4.2, it is a different feature than it looks: the threshold
> applies per _file_ (every file must individually clear the bar, so one
> legitimately uncovered file fails any positive value), a key you omit still
> enforces a hidden ~0.9 default, singular key names (`line`) are silently
> ignored, and a miss prints nothing — it exists only in the exit code
> ([oven-sh/bun#17028](https://github.com/oven-sh/bun/issues/17028), still
> open). On 1.4.0 the gate was also silently inert under
> `coverageReporter = ["lcov"]` without `"text"`; on 1.4.2 it enforces under
> either reporter.
> `test-lanes.unit.test.ts` pins the key's absence so it cannot come back by
> accident.

When raising or repairing coverage, prioritize release-critical surfaces first:

- Auth lifecycle routes and logout/session transitions
- Connector settings CRUD and provider validation errors
- Chat orchestration and streaming UI states
- Gallery loading, empty, pagination, and download flows

## Unhandled Errors With Green Test Counts

A frontend run can report every file and every test as passed and still print a
`# Unhandled error between tests` block — and exit 1. That is not a flake. Do
not re-run it. CI already failed correctly. The green counts are why it looks
like noise.

The mechanism is always the same. Something outlives the test that started it —
a timer, a `lazy()` chunk behind a Suspense boundary, an unanswered `fetch` — and
lands after the environment it belonged to is gone or after React stopped
watching. The result is attributed to whichever file happened to be running.
It only reproduces when the suite is loaded enough for the callback to land in
that gap, so it does not show up in a local single-file run, and re-running the
job in CI is a coin flip.

Three guards exist for the three shapes this takes under `bun test` + happy-dom,
and a change that removes one will not fail any test:

- `bun.setup.ts` installs a `fetch` that rejects immediately, so an unanswered
  request cannot open a socket to `localhost:3001` and strand an
  `ECONNREFUSED` under an unrelated file.
- `support/harness/timers.ts` drains the fake-timer queue before restoring real
  ones, because React Query announces through a live `setTimeout(callback, 0)`
  and dropping one leaves its notify manager unable to deliver again.
- `support/harness/render.tsx` exports `flushAsyncRender()` for a render whose
  content arrives asynchronously; without it the Suspense resolution lands
  outside `act` and prints a warning on a passing test.

### Where to look

The stack in the job log names the leaking library. The "originated in" file is
where the run was when the timer fired, not where the timer was scheduled.
Treating that path as the owner is half of why this class is expensive.

### How to find the owner

Log inside the suspect hook or module and run the whole suite. The file that
reports the error is usually not the one that scheduled the timer.

### The rule

A component that schedules a timer clears it on unmount. A test never mounts a
third-party client whose teardown is deferred.

### Known instances

- `4d936696`. `ToastProvider` scheduled a 4s auto-dismiss `setTimeout` per toast
  and never cleared it. The originated-in file was
  `tests/unit/components/git-panel.test.tsx`.
- `b96e319a`. `useRealtimeInvalidation` reads the Better Auth session, so every
  component that syncs anything subscribed the session atom. nanostores tears an
  atom down 1s after its last listener leaves, and that disposer removes a
  `window` event listener. 18 test files mounted the real client. The
  originated-in file was `tests/unit/features/library/backup-list.test.tsx`.

The QA report and the Test job step summary lead with these error headlines when
the suite failed, and link here.

## Dangling Processes And Spawn Diagnostics

`killed N dangling process` in a `bun test` log means **a test timed out** and Bun
killed the children that test spawned. Two things about that line cost real time
in #922 and are worth knowing before you read one:

- It is a **consequence** of the timeout, not a cause. A test that leaks a child
  and passes prints nothing.
- It is printed **above** the `(fail)` it belongs to, so it reads as if the
  previous, passing test leaked something.

It also never says _which_ child. `MANGOSTUDIO_SPAWN_DIAGNOSTICS=1` does:

```bash
MANGOSTUDIO_SPAWN_DIAGNOSTICS=1 bun run --filter @mangostudio/api test:integration
```

Every `Bun.spawn`/`Bun.spawnSync` and every `node:child_process`
`spawn`/`exec`/`execFile`/`fork` (and their sync forms) logs one stderr line
with the command, the pid and elapsed time, and a second line when the child
exits. A child that logs a spawn and no exit is one that outlived the run.

`bun test` on 1.4.2 exposes no current-test API — not `expect.getState()`, not a
hook argument — so events carry elapsed time rather than a test name. Interleaved
with the reporter's `(pass)`/`(fail)` lines that still places a spawn between two
named tests.

The wrappers live in `apps/api/tests/support/setup/spawn-diagnostics.ts` and are
installed by that workspace's preload only, so this is an api-lane instrument.
No CI workflow sets the flag since #922 closed; unset, nothing is installed and
nothing is paid for. To chase a CI-only hang, set it in the `env` of the one step
that runs the api lane, not at workflow scope.

> **Local is a child process.** `createLocalRuntimeConnector` spawns the
> `mangostudio-runtime` binary for every connection, so a test suite that connects
> Local per test spawns and handshakes one runtime per test. Connect once per file
> instead (`tests/support/fixtures/local-runtime-user.ts`); the checkpoint suites
> are the worked example. Closing the connection waits for the child to exit.

> **`pgrep -f` matches its own command line.** A wait loop shaped like
> `until ! pgrep -f "bun run test"; do sleep 1; done` never terminates when it
> runs inside a `bash -c "..."` wrapper (a background watcher, a CI step) whose
> own command line contains the same pattern — `pgrep -f` greps full command
> lines, including the grepping process's. Capture the target's pid at launch
> and poll `kill -0 "$pid"` instead, or run the command in the foreground and
> skip the wait loop entirely.

## CI Runtime Binary

Every lane that starts a hub needs the `mangostudio-runtime` binary Local launches.
`.github/workflows/local-runtime.yml` builds it once per CI run (a Linux debug build, with
the cargo cache) and uploads it as `local-runtime-linux-x64`. The composite action
`.github/actions/local-runtime` downloads that artifact — or builds the binary itself when
no artifact is named — asks it for `--version`, and exports `MANGOSTUDIO_RUNTIME_BINARY`
for the rest of the job. A missing or broken binary fails that step by name instead of
surfacing as scattered Local connect failures. The artifact also carries the
`fake_cursor_agent` example, built in its own cargo invocation and exported as
`MANGOSTUDIO_FAKE_CURSOR_AGENT`, so the external-agent qualification suites run in the
ordinary shards instead of skipping.

- `test.yml` takes the artifact name as a required `runtime_artifact` input, and every
  shard runs the action before its tests. The frontend lane does not need it.
- `browser-smoke.yml` takes the same input. A manual dispatch builds one runtime artifact for both browser jobs.
- `randomized-order-nightly.yml` builds it in its api lanes.
- `cargo-shim.yml`'s `real-binary-qualification` builds its own and runs every api test file
  that imports `tests/support/rust-runtime-binary.ts`, directly or through another support
  module, on macOS and Windows, except the opt-in live smoke named in `OPT_IN_TESTS`.
  `scripts/lib/rust-lanes.ts` discovers those files and
  owns the paths that make the lane relevant, so a new Rust-backed test needs no workflow
  edit; `scripts/tests/rust-lanes.unit.test.ts` fails if one would be missed.
  Ubuntu runs these files in the ordinary CI shards against the same debug runtime and
  fake agent. `scripts/tests/qualification-shards.unit.test.ts` checks that every discovered
  qualification file belongs to a sharded coverage lane, and that every shard receives
  both binaries from `local-runtime.yml` before its tests. A missing file or artifact
  handoff fails the guard by name.

### API serve shutdown fixture

The serve signal case in `rust-runtime-qualification.integration.test.ts` gives
its never-finishing installer a 10-second deadline. An independent
`expectRuntimeChildAlive(child, 5_000)` observer starts before SIGTERM and rejects
an exit during the next five seconds. The eventual runtime exit, installer-PID
cleanup and 30-second case budget still apply. A three-second installer deadline
was shown to fail the live observer against the real binary. Other stdio fixture
holds and their default 20-second installer deadline are retained. The serve
signal case remains skipped on Windows. This deadline applies to the qualification fixture.

## Cargo targets in worktrees

Each worktree must own its writable Cargo target directory. Sharing one across
worktrees with different sources or version stamps can make Cargo exit zero
while the binary still reports the other worktree's version. A successful build
alone therefore does not establish source identity.

Keep the default `<worktree>/target/`, or set a dedicated real-disk
`CARGO_TARGET_DIR` for that worktree. Derive runtime and fixture paths from that
same target. No two active worktrees may write the same target.

For runtime-backed API tests, build the normal runtime first, then the named
fixture in a separate invocation so the fixture's SDK testing feature does not
enter the runtime build:

```bash
cargo build --locked -p mangostudio-runtime --bin mangostudio-runtime
cargo build --locked -p mangostudio-runtime --example fake_cursor_agent
```

Confirm that the runtime's checksum remains unchanged after the fixture build,
and point `MANGOSTUDIO_RUNTIME_BINARY` and `MANGOSTUDIO_FAKE_CURSOR_AGENT` at
those qualified files when they are outside the default paths.

## Rust Workspace Tests

The Rust workspace tests run under [cargo-nextest](https://nexte.st), locally and in
`cargo-shim.yml`, one process per test:

```bash
cargo install cargo-nextest --locked --version 0.9.151
cargo install cargo-shear --locked --version 1.14.0
cargo fmt --all -- --check
cargo shear --deny-warnings --locked
cargo clippy --workspace --all-targets --all-features --locked -- -D warnings
cargo nextest run --workspace --all-targets --all-features --locked --retries 0
cargo test --doc --workspace --all-features --locked
RUSTDOCFLAGS="-D warnings" cargo doc --no-deps --workspace --all-features --locked
```

`bun run check --rust` runs the rustfmt, cargo-shear, Clippy and rustdoc commands above, one
after another; `bun run test --rust` runs nextest and the doctests in a phase of their own,
after the unit and integration phases. Each fails when a tool it needs (`cargo`,
`cargo-shear` for check, `cargo-nextest` for test) is missing instead of skipping. The lane is opt-in: `--all`, a bare `bun run check` and the
pre-commit hook never start cargo. With `--staged` or `--changed`, `--rust` runs only when
a changed path is in `RUST_WORKSPACE_PATHS` (`scripts/lib/rust-lanes.ts`), the list
`cargo-shim.yml` selects its lanes with. `scripts/tests/rust-workspace-lane.unit.test.ts`
fails when a lane command stops matching its `cargo-shim.yml` step.
`bun run clean --rust` removes the cargo target directories, including the
`mangostudio-runtime` binary the API tests spawn.

### CI tool pins

Every `tool:` that a workflow or composite action hands to `taiki-e/install-action` names an
exact `<name>@<major>.<minor>.<patch>`, and one tool never appears at two versions. A bare name
installs the newest release, so a tool release could change a gate's verdict on a commit nobody
touched. Dependabot does not bump `tool:` strings: raise a pin by hand, in every file that
names the tool, then in the table below.
`scripts/tests/workflow-hygiene.unit.test.ts` fails on an unpinned entry or a version split.

| Tool                  | Version   | Where                                                                    |
| --------------------- | --------- | ------------------------------------------------------------------------ |
| `cargo-deny`          | `0.22.0`  | `dependency-audit.yml`, `protocol-ci.yml`, `rust-fresh-dependencies.yml` |
| `cargo-fuzz`          | `0.13.2`  | `protocol-fuzz.yml`                                                      |
| `cargo-hack`          | `0.6.46`  | `protocol-ci.yml`, `protocol-release.yml`                                |
| `cargo-llvm-cov`      | `0.9.1`   | `rust-coverage.yml`                                                      |
| `cargo-nextest`       | `0.9.151` | `cargo-shim.yml`                                                         |
| `cargo-semver-checks` | `0.51.0`  | `protocol-ci.yml`                                                        |
| `cargo-shear`         | `1.14.0`  | `cargo-shim.yml`                                                         |
| `cargo-zigbuild`      | `0.24.1`  | `.github/actions/setup-zigbuild`                                         |

`install-action` has no prebuilt entry for `cargo-fuzz`, so it installs that one through its
`cargo-binstall` fallback (`cargo-binstall` itself comes from the manifest of the pinned action
SHA). The `@0.13.2` suffix reaches `cargo binstall cargo-fuzz@0.13.2` unchanged.

### Unused dependencies

`cargo shear --deny-warnings --locked` fails on a dependency, dev-dependency or
target-specific dependency that no source file of its crate reads. It is a syntactic scan,
so it needs no build and no nightly, and runs in well under a second. Cargo's own
`unused_dependencies` lint (workspace lints in `Cargo.toml`) stays on, but it skips
dev-dependencies and a dependency another crate also pulls in. `--deny-warnings` also fails
an unlinked source file and an allowlist entry that no longer matches anything.

A dependency kept only for feature unification or linking, or a file shear cannot follow,
goes in that crate's `[package.metadata.cargo-shear]` (`ignored` or `ignored-paths`) with a
comment above the table giving the reason;
`scripts/tests/rust-unused-dependencies.unit.test.ts` requires the comment and pins the
Cargo Shim step. The one entry today is `crates/mangostudio-runtime/src/cli/user_service.rs`:
`cli.rs` mounts its parent module with `#[path]`, which shear does not resolve.

### Pass stamps

cargo skips a build that is up to date, but nextest and the doctests still run every case:
37 s for an unchanged tree on the machine that measured it. `bun run test --rust` therefore
records a pass stamp per task in `.mango/pass-stamps/` and reports a task that already
passed with the same inputs as `(replayed <key>)` without starting it (0.6 s for the same
tree). `bun run check --rust` has no stamps: cargo answers an unchanged tree in about 3 s.

A stamp is a SHA-256 key and nothing else; no output is saved or restored. The key covers:

- the bytes of every working-tree file the crates read: `RUST_WORKSPACE_PATHS`, every file
  the crate scan in `scripts/lib/crate-inputs.ts` finds (including the English catalog, which
  the CI lane leaves to another test), `package.json`, `bun.lock`, `.bun-version` and
  `patches/**` for the Bun fixture the runtime tests start, and a local `.cargo/**` or
  `.config/nextest.toml`. Modified and untracked files count; a deleted file leaves the list;
- `rustc -Vv`, `cargo -V`, the nextest version, the Bun version and revision, and the host
  platform;
- the task's command line and environment, and the caller's `RUSTFLAGS`, `RUSTDOCFLAGS`,
  `RUSTC_*`, `RUSTUP_TOOLCHAIN`, `CARGO_*`, `NEXTEST_*`, `XDG_RUNTIME_DIR` and `MANGO*`
  variables (all but `MANGO_RUNNER_GROUP`, which differs on every run).

Only exit 0 is recorded. The key is taken before the run and again after it, and the stamp
is written only when both agree, so an edit made while the tests ran is not credited to
them. A missing or malformed stamp is a miss. Stamps are never read or written when `CI`
is set. `bun run test --force` ignores them and also passes `--force` to Turbo, so one flag
reruns every selected lane. `bun run clean` removes them.

A test that depends on something outside that list (a tool on `PATH`, a file under `$HOME`)
is not covered: run with `--force` when you change one.

The TypeScript protocol suite in the unit phase (`root:test:protocol`) is stamped the same
way. With every other unit lane restored from Turbo's cache it was the whole 6 s of an
unchanged `bun run test --unit`; replayed, that run takes under a second. Its key
(`scripts/lib/protocol-test-stamp.ts`) covers the files under `PROTOCOL_PATHS`, the root
`package.json`, `bun.lock`, `.bun-version`, `bunfig.toml` and `tsconfig.json`,
`scripts/lib/**` and `scripts/tests/support/**`, plus the command, the Bun build, the host
and the caller's `MANGO*` and `XDG_RUNTIME_DIR` variables.
`scripts/tests/protocol-test-stamp.unit.test.ts` fails when a protocol source imports a file
from outside that list or the package gains a workspace dependency. The lane is a stamp and
not a Turbo task because the native-Bun qualification inventory certifies the exact command
`scripts/test.ts` starts it with.

`bun run check` stamps seven source scans: the four import-cycle scans (`frontend:cycles`,
`api:cycles`, `shared:cycles`, `root:cycles`), `root:node-env-branches`,
`frontend:api-import-boundary` and `root:shared-import-boundary`. They are pure functions of
the repository's JS, TS and JSON files, its symlinks and its installed workspace links. On an unchanged tree a full `bun run check` took 1.9 to 2.6 s with the scans
replayed and 5.4 to 6.4 s with the stamps cleared (three interleaved pairs, one loaded
Linux machine). Their stamps are off in CI, with `bun run check --force` (which also passes `--force` to Turbo), and for every
run that writes a `--report-file`.

One key serves all seven, in `scripts/lib/source-scan-stamp.ts`. A key per workspace would be
unsafe: the cycle scan follows imports through tsconfig `paths` and the `node_modules`
workspace links into other workspaces, so any file can change another scan's verdict. The
key is the content of:

- every file Git lists (tracked, or untracked and not ignored) with a `.ts`, `.tsx`, `.mts`,
  `.cts`, `.js`, `.jsx`, `.mjs`, `.cjs`, `.json` or `.jsonc` extension, plus `bun.lock`,
  `.bun-version` and `bunfig.toml`;
- every file on disk with one of those extensions outside what the cycle scan skips
  (`isCycleScanExcluded` in `scripts/lib/source-scan-paths.ts`: `node_modules`, `.git`,
  `dist`, `coverage` and `.turbo` at any depth, the root `.mango` and `target`, the fuzz
  crate's `target`, and `.claude/worktrees`). That is where gitignored generated source
  comes in, and it is a superset of every file an import can resolve to, because the scan
  only follows an import to a local file it does not skip;
- the paths the `NODE_ENV` and frontend import scans enumerate, taken from the same functions
  those scans call (`listNodeEnvScanPaths`, `listFrontendBoundaryPaths`), because their
  globs skip fewer directories than the cycle scan does;
- the `node_modules` links that point at workspaces, read from the repository root and from
  every workspace the root `package.json` names (Bun's isolated layout resolves
  `@mangostudio/shared` through `apps/api/node_modules` first);
- every symlink the cycle scan's walk meets and every symlink Git lists, as
  `path -> readlink target`. The scan follows an import through a link to files the key
  already hashes under their real paths, so retargeting `apps/api/src/vendor` from one tree
  to another changes the verdict while no hashed byte moves;
- the sorted list of Git-listed source paths. The file set unions Git and disk, and
  `root:shared-import-boundary` reads only the Git part, so a file that moves between ignored
  and listed (a `.gitignore` edit or `git add -f`) must change the key without a byte of it
  changing;
- the Bun version and revision, the host platform, and the task's command.

Files under `.mango/pass-stamps` are never part of the key. Third-party `node_modules`
content is covered by `bun.lock` and `.bun-version`, the same assumption the protocol stamp
makes. Not covered: a file outside the repository, such as a `node_modules` or
`package.json` above the checkout or `~/.bunfig.toml`; the scans drop an import that
resolves there. A tool that writes a JSON or source file inside the key's paths while the
scans run, such as a Turbo cache directory inside the checkout, changes the key mid-run and
no stamp is recorded; that is a rerun and never a stale pass.

A key that cannot be computed, such as an unreadable directory (`EACCES` on a root-owned
volume under the checkout), is a miss as well: the scans run, the reason is printed once and
no stamp is written. It never fails the check. Until that directory is readable the
scans stay unstamped.

A run takes the digest at most twice, however many scans it holds, and once when every scan
replays. The first digest is shared by all seven and taken before they start. The second is taken once the last scan still running has
ended, and goes to every scan that passed, so an edit made during a run is not credited to it.
A scan that fails or cannot start counts as ended and does not hold the others up. A scan that
does not pass gets no stamp.

Hashing about 3,800 files and 28 MB is a synchronous pass of roughly 200 ms, during which the
runner can neither spawn nor reap. The digest therefore keeps a per-file hash cache in
`.mango/pass-stamps/source-scan-file-hashes.cache`
(`scripts/lib/file-hash-cache.ts`) and reads only the files whose stat changed. An entry is
reused only when size, mtime, ctime and inode all match; ctime catches a tool that rewrites a
file and restores its mtime. Like Git's racy-index rule, an entry is not stored for a file whose
mtime or ctime is within 60 s of the start of the pass, so a recently written file is read again
next time. The window is that long because a write through a shared memory map moves the
timestamps only once until the kernel writes the page back (30 s by default on Linux). Symlinks are never cached, because a link's own stat does not move
when its target's bytes do. The cache holds no verdict. It is a stat cache with the limits of Git's index: bytes that
change while size, mtime, ctime and inode all stay the same are not seen. A missing,
unreadable, malformed or older-schema file means every file is hashed, a failed write is ignored,
and the file is written by renaming a complete temporary one.
`scripts/tests/source-scan-stamp.unit.test.ts` checks that every file the real scans read in
this repository is in the key, that the key changes for each kind of input, and that a
cycle introduced after a stamped pass is caught.

The version is the one `cargo-shim.yml` installs through the SHA-pinned
`taiki-e/install-action`; `scripts/tests/rust-nextest.unit.test.ts` fails when the two
differ, and when the CI command stops matching the one above. nextest does not run
doctests, so they stay on `cargo test --doc`, and the ignored fixture generator
(`generate_rust_fixture`) stays on `cargo test -- --ignored`.

- Same test set. nextest lists the same libtest binaries, and the workspace job's
  "Check nextest runs the libtest test set" step runs
  `bun scripts/bench/rust-test-inventory.ts capture`, `capture-nextest` and `compare` on
  macOS and Windows, which execute nextest. Ubuntu executes instrumented libtest directly. A case that one runner lists and the other does not, or flags `#[ignore]` differently,
  fails the job and is printed by its `<package>/<kind>/<binary>::<test>` identity.
- No retries. `--retries 0` is on every command line, and the workflow tests reject
  `NEXTEST_*` environment overrides and any `.config/nextest.toml` content beyond the one
  serial group below (no retries, `default-filter`, skips or other overrides), so a flaky
  test fails the gate instead of passing on a second attempt.
- Real PowerShell runs one test at a time. Each `windows_tests` fixture in
  `crates/mangostudio-runtime/src/cli/user_service.rs` that starts a real PowerShell and
  CIM query (`ProcessExec`, or a `WindowsFixture` it queries) belongs to the
  `windows-powershell-fixture` test group in `.config/nextest.toml`, `max-threads = 1`.
  nextest runs one process per test, so a `static Mutex` serializes nothing here; only a
  test group does. The reason is run 43724320796: nextest started four of these tests at
  once on a starved `windows-latest` runner, four cold PowerShell and CIM startups stacked,
  and three hit their 30 s cap, where alone each takes 2.4 to 5.3 s. The group lists exact
  test names, so a new fixture test is not serialized until it is added there.
  `scripts/tests/rust-nextest.unit.test.ts` reads the module and fails when a test that
  uses `ProcessExec` or `WindowsFixture` is missing from the filter, or the filter names a
  test that does not start PowerShell. It cannot see PowerShell started through a helper in
  another module, so a new helper of that kind needs its callers added by hand. The
  module's fixture scripts run under the named `FIXTURE_SCRIPT_TIMEOUT` (60 s), which the
  same test enforces. It is a hang guard for scripts whose assertions read output, not the
  30 s `MANAGER_TIMEOUT` an operator waits on in production. The group matches nothing on
  Linux because the module is `cfg(windows)`; only the Windows lanes exercise it.
  `tests/subprocess_windows.rs` also starts PowerShell, behind an in-process lock that
  separate nextest processes do not share; it is not in the group.
- Process isolation. A test that passed only because another test in its binary had already
  initialised process state now runs alone and fails; fix the test, do not retry it.
- Ubuntu's CI run of this set is the instrumented libtest one in `rust-coverage.yml`
  (see below); macOS, Windows and the Windows ARM64 runtime lane run nextest. Ubuntu also runs
  `cargo test -p mangostudio --all-targets --locked` to test the launcher with its own default
  features, separately from workspace feature unification, on the shared Rust 1.100.0 minimum.

## Rust Coverage In CI

The Ubuntu run of the Rust workspace tests is instrumented: `rust-coverage.yml`
(called from `ci.yml`) runs `cargo llvm-cov --no-report --workspace
--all-targets --all-features --locked` on the plain libtest runner, and the QA
report shows line, function and region coverage per crate (`mango-protocol`,
`mangostudio`, `mangostudio-runtime`, `mangostudio-runtime-contract`). Branch
coverage is not collected and doctests are not instrumented. See
`docs/reference/ci.md` for where the job lives and why.

Reproduce it locally with `cargo install cargo-llvm-cov --locked --version
0.9.1`, `rustup component add llvm-tools-preview`, then `cargo llvm-cov
--no-report --workspace --all-targets --all-features --locked` and `cargo
llvm-cov report --json --summary-only`. Tests that spawn an instrumented binary
with a cleared environment write `default_*.profraw` into the child's working
directory (ignored by the repository) instead of the collected profile, so
those children contribute no coverage.

## CI Artifact Retention

CI artifacts fall into five retention classes. Use these policies for new uploads.

| Class               | Examples                                                                                      | Policy                                                 |
| ------------------- | --------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| Test job retries    | `test-timings-baseline-<attempt>`, `test-shard-<n>`, `test-shard-frontend`, `qa-test-metrics` | 30 days. Targeted reruns can reuse them.               |
| Job-to-job handoff  | `qa-rust-coverage` (→ qa-metrics), `local-runtime-linux-x64` (build → shards, browser smoke)  | 1 day — consumed within the same run                   |
| Failure diagnostics | `test-shard-<n>-log`, merged coverage, Playwright traces and report                           | 7–14 days, uploaded only `if: failure()`               |
| Release assets      | staged binaries and packages in the release pipeline                                          | 30 days                                                |
| Main-push baselines | `qa-metrics` envelopes from green `main` CI runs                                              | 90 days — exact-SHA baselines for future PR QA reports |

Green runs summarize their outcome in the step summary (`$GITHUB_STEP_SUMMARY`)
instead of uploading success-only artifacts. The browser-smoke workflow keeps a
`workflow_dispatch` input (`always_upload_report`) to upload the HTML report for
a passing run when needed.

## CI Cache Policy

All dependency and intermediate-state caches are owned by composites under
`.github/actions/`; workflows must not call `actions/cache` directly. The shared
`cache-scoped` composite owns the write-scope, trusted-`main` restore keys, and
step-summary diagnostics for every family. Callers supply `family`, `path`, and
a `validity` string (toolchain versions plus content hashes). Every family is
invoked from the workflow that produces or consumes it. `setup-mango` runs a
frozen install and transfers no Bun package cache on any runner: every runner this
repository uses is Linux, macOS, or Windows on x64 or arm64, and an empty-cache
install beat restore-then-install on all six classes.
[First hosted comparison](https://github.com/juliopolycarpo/mangostudio/issues/2025) ·
[Remaining runner classes](https://github.com/juliopolycarpo/mangostudio/issues/2057)

| Family              | Producer / consumer | Path                      | Invalidators                                             | Restore behavior                  |
| ------------------- | ------------------- | ------------------------- | -------------------------------------------------------- | --------------------------------- |
| Turbo task output   | check, build        | `.turbo/cache`            | OS, arch, Bun, Turbo, lane, lockfile, manifests, configs | lane-scoped trusted-`main` prefix |
| Workflow lint tools | check               | `.mango/artifacts/tools/` | pinned tool manifest                                     | exact trusted restore only        |

Inside the Turbo task output family each task is keyed by Turbo's own hash. The cached
API unit task includes the SHA-256 of the runtime binary in it (see [API](#api)); without
that, a rebuilt binary would replay a stale pass out of this cache.

Root Bun dependency patches are global Turbo inputs through `patches/**` in `turbo.jsonc`.
The Bun lockfile records their paths, so changing only patch bytes otherwise leaves task
keys unchanged. Editing a patch invalidates every cached task, including build, typecheck
and unit lanes, while unchanged patches retain the same keys.

`mode` selects `restore-save` (default), `restore`, or `save`. The `lint-tools`
family uses `exact-restore: true` to require a version-exact match for its
checksum-pinned tools, and saves only on a push to `main`: other runs restore
that entry with `mode: restore`. Only `mode: restore` uses `actions/cache/restore` and
reports the key it matched, as `matched-key`. `restore-save` reports primary-key
hits in the step summary alone.

### Turbo snapshot rotation

`actions/cache` never overwrites a key. A snapshot keyed by validity alone keeps
the contents of the first run that saved it: a later run that restores it
exactly computes whatever the snapshot lacked, skips its save because the key
exists, and throws those outputs away. The check and build lanes therefore pass
`rotate: "true"` to a `restore` before the work and a `save` after it
(`rotate` is rejected for `restore-save`, whose entry cannot be conditional):

- **Key.** The save key is the write-scope key plus `-<run id>-<attempt>`, so it
  never collides and never leaves its scope: `pr-<number>` for a pull request,
  `main` only for a push to `main`, `run-<id>` for anything else. The restore
  asks for the newest entry under the scope's own prefix (pull requests only),
  then under `main` with the same validity, then under the lane's loose `main`
  prefix. A pull request therefore restores its own earlier snapshots and
  `main`'s, and `main` restores nothing a pull request wrote.
- **Validity.** Besides the OS, Bun revision and Turbo version, the lane key
  hashes `bun.lock`, every `package.json` and every workspace `turbo.json`
  (`apps/*`, `packages/*`) next to `turbo.jsonc`. Turbo's own task hashes already
  cover each of these, so none of them decides whether a task hits. A change
  does not isolate the old snapshots: the restore falls through to the lane's
  loose `main` prefix, takes the newest snapshot of the previous validity and
  carries its entries forward, so only Turbo's task hash decides what replays.
- **When it saves.** `restore` records a baseline right after the archive is
  extracted; `save` runs only if the job succeeded and `.turbo/cache` holds a
  `*.tar.zst` newer than that baseline, which means Turbo ran a task the snapshot
  lacked. Only the payload counts: Turbo rewrites an entry's `-manifest.json` on
  every hit. A run that only hit saves nothing.
- **Retention.** Every save carries what it restored plus the new outputs, so
  the chain would only grow. Each lane's job sets `TURBO_CACHE_MAX_SIZE=16MB`: at the
  start of the run Turbo deletes the oldest entries (by mtime, which the archive
  preserves) until the rest fit, so a snapshot is at most 16 MB plus one run's
  outputs. A lane saves at most one snapshot per run, and only a run that
  computed something; the newest is the only one anyone restores, and the
  superseded ones are not accessed again, so GitHub removes each seven days
  after its last restore (or earlier, least recently used first, at the configured
  repository storage limit). Turbo does not delete caches or need `actions: write`.
- **Quota.** The two lanes' complete sets are 3.6 MB (build) and 6.5 KB (check). A run that recomputed every build task wrote
  3.6 MB of new entries, so the next snapshot was 7.2 MB, and its save took
  about a second. With roughly 56 pushes to `main` and 15 pull
  requests a week, every run saving at today's sizes would hold about 0.4 GB in
  a rolling week; if every run saved a full 16 MB chain it would be about 2.3 GB.
  The gate job's cache-usage summary lists the `turbo` family, so growth shows
  there before it shows as an eviction.
- **No test lane.** `test.yml` restores and saves no Turbo snapshot. The only
  cacheable task its shards run is `//#test:scripts`, whose inputs
  (`$TURBO_DEFAULT$`, `scripts/**`, the timings snapshot) change on nearly every
  push, and the `test:coverage` tasks are `cache: false`. Hosted logs held 1
  `//#test:scripts` hit in 59 runs (16 consecutive successful shard 1 runs on
  2026-11-11..13: 0; every 6th successful run on 2026-10-30..11-10: 1 of 43),
  while each run restored a ~16 MB archive twice and uploaded a new one. On
  2026-11-13 the test lane held 421 Actions cache entries (6.79 GB) against 471
  (5.42 GB) for build. Re-count the hits in the shard logs before adding a
  cache back, and add one only once a cacheable task with inputs that hold
  across pushes runs there. Existing `turbo-*-test-*` entries are never
  accessed again and expire through GitHub's normal eviction; no cleanup script
  removes them. `cache-policy.unit.test.ts` pins the absence.

### Pull-request runtime artifact profile

`runtime-build.yml` defaults to the shipping profile: fat LTO and one codegen
unit. CI's distribution and PR release dry runs explicitly request `light` on
`pull_request`: no LTO (`lto=off`) and 16 units, including PRs that change Rust. The
binary-smoke rebuild passes the same selection, but it runs only from
`workflow_dispatch`, so it resolves to shipping. The overrides live at job scope, so
rust-cache's CARGO environment hash separates both exact and fallback keys by
profile. A light cache miss does not restore shipping state. PRs never save;
the light entry comes from the main-push seed described below.
Shipping receives an empty override map, preserving its existing Cargo
defaults and cache environment identity.

The light profile drops LTO because the ThinLTO pass over the whole dependency
graph dominates a warm rebuild, and a PR binary is only smoked, never published.
Only `lto` and `codegen-units` change: `panic = "unwind"`, `strip = true` and the
per-package `opt-level = "s"` overrides still come from the root manifest. The
trial is in [light-profile-lto.md](measurements/light-profile-lto.md). Because
rust-cache hashes `CARGO_*` into its key, the `lto=off` profile has a new key and
restores nothing until the first main-push seed saves it. The PR that changes the
profile and every PR before that seed build cold.

The builder rejects empty/unknown profiles and every non-PR light artifact
request before checkout, Cargo setup, or cache access. Light requests also
require the actual Cargo overrides to be `lto=off` and 16 codegen units, and
shipping requests reject any LTO or codegen-unit override. Main,
tags, schedules, manual runs, and publication remain shipping. Main is the first shipping
build of a PR change; its runtime and complete smoke lanes remain mandatory
before Canary. A failure unique to the shipping profile can make main red
after a green PR and blocks publication.

#### Light cache seed

CI's `runtime-cache-seed` job fills the light entry. It runs only on a push to
`main`, after the Gate passes, and calls `runtime-build.yml` with
`mode: cache-seed`, `profile: light` and `cache: true`. The default mode is
`artifact`. A seed and a PR light build share the matrix, runner, and job
environment. Both use the same Cargo cache key,
`v0-rust-profile-<sha256 of the root profile tables>-runtime-build-<platform>-<OS>-<arch>-<CARGO env
hash>-<lockfile hash>`.

After Rust toolchain selection, the seed checks for an exact cache hit before
installing Bun, Zig, and cargo-zigbuild. This lookup is the only mode-specific
step before the shared cache step. It uses the same rust-cache composite and
key inputs, with `lookup-only: true` and `read-only: true`. A hit skips setup and
the build. A miss runs the shared setup and cache step so the cache excludes tools
installed before the writer runs. `runtime-profile.unit.test.ts` checks the shared
key inputs and reproduces rust-cache v2.9.3's hash for both paths and every target.

The guard accepts `cache-seed` only for a `push` to `refs/heads/main`, profile
`light` with LTO off and 16 units, the cache on, and an empty
`artifact_prefix`. Artifact mode still rejects light on every event except
`pull_request` and requires a prefix. The seed has no upload step to reach: the
single `actions/upload-artifact` step is conditional on `mode == 'artifact'`,
and the job holds `contents: read` only. Light bytes that did reach a bundle
would still stop at publication: the distribution manifest records the runtime
profile, and Release and Canary require `shipping` (see `releasing.md`). A
lockfile, root profile table, `rust-version`, pinned toolchain, or Cargo environment change can
produce an exact-key miss; a root manifest edit that leaves the profiles alone cannot. The next main push also replaces an entry evicted by the 12-day
retention.

The job waits on the Gate and nothing waits on it, so it never gates a
mandatory lane or Canary. It sits outside the Gate's `needs`, which the
`ci-gate` tests allow because it needs the Gate. Its job-level concurrency group
`light-runtime-cache-seed` does not cancel in-flight saves. CI's own main group
already runs main pushes one at a time. The CI run now ends after the seed, so a
cold seed can delay the next main run's start; if that shows up in measurements,
move the seed to a standalone workflow and register it as a Rust cache writer.

Capacity, from the repository on 2026-10-15: the configured limit is 40 GB, the
active caches hold 16.3 GiB, and each shipping runtime entry is about 243 to 253
MiB. Light archives are unmeasured. If they are the same size, one light
generation adds about 2 GiB for the eight targets and a replacement generation
doubles that until `rust-cache-cleanup.yml` deletes the older one, which stays
under the 35 GB admission ceiling. Measure the first seeded light archives
before relying on that, and recheck the limit; the Gate's cache report (see
[Cache accounting and write recovery](#cache-accounting-and-write-recovery))
records it. The cleanup family registry already keys on the environment hash,
so light and shipping entries of one target stay separate families of the same
name. The report's family table adds both profiles into one
`rust/runtime-build-*` row. A second table lists every Rust family that one
runner holds under more than one environment hash, which separates the light
archive sizes. The hash includes the runner's `rustc -vV` and `CARGO_HOME`, so
the report cannot name the profile; the hash that appears after the first seed
is the light one.

Cost: a seed on a key miss is up to eight light builds on one main push, and
each other main push starts eight runners that only look the entry up. Neither
cost has been measured, and no PR speedup is claimed yet.

Hosted acceptance still requires current-head logs showing thin/16 on PRs and
fat/1 with green smoke on main, then at least five comparable PR pushes with
per-platform build and Gate medians. Report cold runs separately from light
cache hits, and retain the Windows binary smoke's 60-second handshake budget.

### Cache accounting and write recovery

The configured repository storage allowance changes with owner settings; the
40 GB figure above was read on 2026-10-15. Treat any figure as evidence, not a
constant: the advisory Gate summary reads
`GET /repos/{owner}/{repo}/actions/cache/storage-limit` and records the returned
`max_cache_size_gb` value and source. The API labels this unit GB; the report
explicitly uses 1 GB = 1,000,000,000 bytes for percentages and labels binary byte
conversions KiB, MiB and GiB. This endpoint requires repository Administration
read permission. Gate retains its `actions: read` token; a 403, missing field or
other unavailable allowance is reported as **unknown**, without falling back to
10 or 35 GiB or adding a privileged token.

The report counts unique cache IDs across pages, reconciles every scoped and
registered Rust family plus `unknown` to the listed bytes, and shows the
separate usage endpoint's byte/count drift. Malformed entries, duplicate IDs,
changing counts, short pages, rate limits and timeouts leave the inventory
**incomplete**, with only observed unique bytes attributed. These reads are not
an atomic snapshot, so even matching counts do not prove that no concurrent
save or eviction occurred. Each request, including response-body decoding, has
a 3-second deadline; the whole report has a 15-second deadline and at most 50
pages of 100 entries. Pages are read one after another, so on a slow API the
deadline is the effective cap: at the 3-second ceiling, only about five pages
(500 entries) fit. The summary then reports **incomplete**, with entries seen
of the expected count and pages read; raise the report budget if that becomes
common. Gate evaluates mandatory results first, then runs the
advisory report with `always()`, `continue-on-error` and a 1-minute step timeout.

Keep three measurements separate when adding or recovering a cache writer:

- **Retained bytes:** the complete listing, family totals and configured storage
  allowance describe eviction pressure. Record partial/unknown states rather
  than inferring capacity from one page or the usage endpoint alone.
- **Transfer cost:** restore/save duration and archive bytes describe network and
  job-time cost. The retained inventory does not measure how often jobs download
  the same archive.
- **Write eligibility:** storage headroom does not prove billing eligibility.
  GitHub Actions or Actions Cache Storage billing budgets can make caches read-only
  below the configured allowance. A restored old entry is not evidence of a
  successful new reservation.

Before expanding writers, keep a recovery receipt from an ordinary authorized
main run: full run/job URL, exact immutable save key and cache ID, successful
reservation/upload logs, post-save complete listing and allowance (or explicit
unknown), family/total bytes and the relevant billing-budget status. Verify that
an older valid base can still restore after the new save. A reservation rejected
by billing remains a blocked write even when the storage report has headroom;
resolve it through the repository owner's billing controls. The reporter reads
only. It does not delete entries, change limits or dispatch a workflow.

Sources: [storage-limit API](https://docs.github.com/en/rest/actions/cache#get-github-actions-cache-storage-limit-for-a-repository)
and [dependency caching limits and billing budgets](https://docs.github.com/en/actions/reference/workflows-and-actions/dependency-caching#usage-limits-and-eviction-policy).

### Rust cache generations

Rust build caches share the repository's configured Actions cache storage
allowance with the shorter lanes. `rust-cache-cleanup.yml` runs trusted `main` tooling after a main
cache writer completes, after rust-cache's post-job save (see "Cleanup triggers" below for which
writers start it), and grants
`actions: write` only to its cleanup job. `scripts/ci/rust-cache-cleanup.ts`
deletes older committed generations by exact ID only when a newer replacement
is listed under `refs/heads/main`. The explicit family registry preserves the
runner OS and architecture, target, compiler/environment hash and cache archive
version, including distinct shipping and light-profile environment hashes.
Only the profile prefix and dependency hash rotate. Sole entries, unknown
families and other cache kinds remain untouched, except the families "Retention for other main
caches" below names. The `fuzz` family is registered (`protocol-fuzz.yml` is a cache writer and
a cleanup trigger; see "Fuzzing" in `docs/protocol/conformance.md`).

Every workflow reaches `Swatinem/rust-cache` through `.github/actions/rust-cache`, which
`scripts/tests/cache-policy.unit.test.ts` pins. rust-cache's restore key is
`<prefix>-<shared key or job>-<OS>-<arch>-<environment hash>`: it leaves the lockfile hash out, so
a dependency bump restores the previous entry, but only while the prefix and the environment hash
are unchanged. The composite keeps both stable:

- The prefix is `v0-rust-profile-<sha256>` over the root `[profile.*]` tables and
  `[workspace.package].rust-version`, comments and blank lines dropped. A profile edit starts a new
  generation, because rust-cache's own key ignores `[profile.*]` and would restore artifacts built
  under the old profile. A dependency bump, a member edit or a comment does not. The retired prefix
  was `v0-rust-<sha256 of Cargo.toml>`, which every dependency bump rotated, so a pull request
  after one found nothing to restore.
- The environment hash covers `rustc -vV` of every installed toolchain, including the runner
  image's preinstalled `stable`, which moves with image updates. Before the cache step the
  composite installs the toolchain `rust-toolchain.toml` pins, uninstalls every other one and makes
  the pinned one the default. A job that needs another (the fuzz nightly) names it in
  `keep-toolchains`; it must already be installed.

The retired prefixes' entries stay recognizable to the cleanup: `v0-rust-<sha256 of Cargo.toml>` and
the bare `v0-rust-fuzz-` keys rust-cache wrote under its default prefix before the fuzz job moved
to the composite. The first main run that saves a profile-generation entry for a family, runner
and archive version lets the cleanup delete that family's remaining entries of either retired
prefix, whatever their environment hash:
pruning the image's toolchain moved every environment hash at once, so the ordinary rule, which
keeps one entry per environment, would never pair them. Before each deletion the
script audits active main writers and fetches the complete listing again; a
detected writer, changed generation or lost replacement defers cleanup until a
later writer's completion. The audit checks pre-start statuses before running
and rejects duplicate run IDs within each paginated status listing. Separate
status queries and cache deletion are not atomic: a newly starting or moving
writer can still escape the audit, and external eviction can remove a keeper.
The script verifies the retained replacement after each deletion and stops
further cleanup if it disappears. It fails on malformed or incomplete API
responses. Preview a captured listing without
network or deletion with `bun ./scripts/ci/rust-cache-cleanup.ts --fixture
<listing.json>`. Verify the total and older-base fallback after the first
post-merge lockfile change before adding more Rust cache consumers.

#### Cleanup triggers

The workflow starts on the completion of `CI`, `Rust fresh dependencies`, `Protocol Fuzz`,
`Randomized Order Nightly`, `Smoke — Browser`, `Smoke — Binary`, `Release` and
`Release Dry Run` on `main`. `Cargo Shim` and `Protocol CI` are registered writers
(the audit still defers while either runs) but not triggers. Each main push starts
all three of CI, Cargo Shim and Protocol CI, and a completion per producer was 57
cleanup runs on 2026-11-20 (about 39 s each, all successful); this keeps one per push.

Why fewer runs cannot strand more than a day of stale entries:

- A cleanup run is global. `selectRustCacheDeletions` groups every listed entry by
  family, OS, architecture, environment hash and archive version and keeps the newest
  of each group, whichever producer started the run. The producer only has to be a
  completed main writer (`isMainCacheWriter`).
- An entry becomes stale only when a writer saves a newer generation of its group, and
  the key rotates only with the root manifest or dependency hash. The 60 days to
  2026-11-27 had at most four commits a day touching `Cargo.toml` or `Cargo.lock`.
- A run that finds an active writer defers and deletes nothing; the next trigger
  retries the whole sweep. So a dropped trigger only matters when its producer outlasts
  CI on the same push. That is uncommon but not excluded: in 17 sampled main pushes
  where both runs completed, Cargo Shim finished before CI every time (median 558 s
  against 991 s over 40 runs), yet its slowest run took 3218 s, and slow runs are
  likely cold-cache runs, which a manifest rotation causes. So the push that creates
  stale generations is the one most likely to defer, and correctness rests on the
  bound below, not on the order. The sweep then waits for the next CI completion on
  `main` or the daily `Randomized Order Nightly`, whichever is first (its slot slips
  when the scheduler or a diagnostics queue delays it).
- Budget: the active caches held 22.9 GB of the 100 GB limit on 2026-11-27, and one
  superseded Rust generation is about 7.5 GB (two held 14.7 GB). A whole day without
  a successful sweep adds at most four rotations, about 30 GB, so the worst case is near
  53 GB, under the limit. GitHub also evicts the least recently used entries past the limit,
  and the superseded ones are the least used.

`cache-policy.unit.test.ts` pins the trigger list, that both companions run on `push`,
that CI is a trigger, and that a daily scheduled writer is a trigger. A `schedule` or
`workflow_dispatch` trigger on the workflow itself is not possible today: the entry
script accepts only a `workflow_run` event and the cleanup requires a completed
trigger run, so it would need a change under `scripts/ci/rust-cache/`.

#### Retention for other main caches

`cache-scoped` families save a fresh key per run on `main`, and `actions/cache` restores only the
newest entry under a restore prefix, so every older entry of a prefix is dead weight that only
GitHub's 7-day eviction removes. The cleanup run that prunes Rust generations also applies
`scripts/ci/rust-cache/retention.ts` to three families, with the same trigger, writer audit,
exact-ID revalidation and post-delete replacement check:

| Family       | Key after `<os>-<arch>-<epoch>-`                                       | Restore prefix (lane)       | Writer                  |
| ------------ | ---------------------------------------------------------------------- | --------------------------- | ----------------------- |
| `turbo`      | `turbo-main-<build\|check>-bun-<bun>-turbo-<turbo>-<sha256>-<run>-<n>` | `build-`, `check-` per lane | `build.yml`, `lint.yml` |
| `timings`    | `timings-main-test-shard-<count>-<run id>`                             | `test-`                     | `test.yml` (merge job)  |
| `lint-tools` | `lint-tools-main-<sha256 of the lint tool manifest>`                   | the family                  | `lint.yml`              |

The Bun and Turbo versions may contain hyphens. Two retired `turbo` shapes are still read so they
are pruned instead of failing the run: the `test` lane and the keys written before rotation, which
have no `-<run>-<n>` suffix.

- **Rule.** Per lane (platform and family, not epoch, validity or archive version) keep the newest
  three entries by `created_at` (ties by cache ID) and delete the rest, oldest first, each paired
  with the lane's newest entry as its replacement. Lanes are coarser than the exact validity on
  purpose: the turbo validity embeds the Bun canary revision, so grouping on it would keep the
  newest entry of every revision ever seen (the 2026-11-28 listing had 38 distinct validities for 88
  turbo entries). A run whose exact validity has no entry falls back to the loose lane prefix, which is
  the newest entry of the lane. The epoch is left out so a `CI_CACHE_EPOCH` bump, which invalidates
  every older entry by design, ages them out against the new ones.
- **Why three.** Restore reads the single newest entry, and the writer audit already defers while
  any main writer runs, so the extra two cover a pull request that resolved its restore key just
  before a save landed and a rerun of an older commit that saves out of order. Deleting a needed
  entry costs one cold turbo run or one unbalanced shard split, never a failed build.
- **Quiet window.** An entry created or restored (`last_accessed_at`) within the last hour is never
  deleted, even beyond the newest three, because a run that restored it a moment ago may still be
  downloading. Entries inside the window still count toward the three.
- **Scope.** Only `refs/heads/main` entries whose key names one of the three families in the main
  scope. Pull request refs, other branches, `run-<id>` scopes (a `schedule` or `workflow_dispatch`
  run on `main` saves under `run-<id>`, which no key restores; they are not cleaned) and every
  family not in the table are never selected.
- **Fails closed.** A main-scope key of a named family that does not match the grammar above, or an
  unreadable `created_at`/`last_accessed_at`, fails the run before any deletion, in the plan and in
  every revalidation. The error names the key and the expected grammar. This also stops the Rust
  deletions of that run, so the failure is seen instead of skipped.
- **Per-run cap.** A deletion costs about ten API requests (the writer audit, two listings and the
  DELETE) against the workflow token's 1,000 requests per hour, so one run attempts at most 25
  retention deletions, oldest first. The 2026-11-28 listing (178 entries) held 133 deletable ones,
  so the backlog clears over six runs; steady state is at most three entries per main push.
- **Preview.** `bun ./scripts/ci/rust-cache-cleanup.ts --fixture <listing.json> [--now <ISO 8601>]`
  prints one run's plan from a captured listing, with the cap applied and the clock pinned by
  `--now`.

### Cargo incremental compilation

Every job that compiles Rust in the dev or test profile sets `CARGO_INCREMENTAL:
"0"`: at workflow level in `cargo-shim.yml`, `protocol-ci.yml`,
`protocol-fuzz.yml`, `rust-fresh-dependencies.yml` and `protocol-release.yml`,
at job level in `rust-coverage.yml`, and on the build step of the `local-runtime`
composite. `scripts/tests/cargo-incremental.unit.test.ts` derives the jobs from
the workflow files and fails when one lacks it.

Incremental state lets a rebuild of one target directory skip work. A CI job
builds once, so it only costs time and disk. Cold target, 34 cores, three
interleaved runs per side, medians, the exact commands the lanes run:

| Command                                                               | Wall, unset to `0` | CPU   | Target directory   |
| --------------------------------------------------------------------- | ------------------ | ----- | ------------------ |
| `local-runtime` build (runtime, then `fake_cursor_agent`)             | 134.5 s to 118.6 s | -5.4% | 2.65 GB to 1.65 GB |
| `cargo clippy --workspace --all-targets --all-features`               | 67.6 s to 64.6 s   | +1.3% | 0.76 GB to 0.37 GB |
| `cargo nextest run --no-run --workspace --all-targets --all-features` | 126.7 s to 112.0 s | -7.2% | 3.88 GB to 2.09 GB |

`Swatinem/rust-cache` (the pinned v2.9.3 exports it in `restore.ts`) already sets
the same value for jobs that restore a cache, so the explicit setting changes
nothing there. It matters for the uncached `workspace-windows-arm64` lane and for the
`local-runtime` composite when its cache step is skipped. `--release` steps are
untouched: the rustc command line of a release build is byte-identical with the
variable unset and set to `0`. Local builds stay incremental, because nothing in
`.cargo/config.toml` or the profiles sets it.

At the time of these measurements, the separate `workspace-msrv` and `target-msrv` lanes were
also uncached. Their checks now run in the native workspace lanes at the shared Rust 1.100.0
minimum, as mapped in [`ci.md`](./ci.md#minimum-supported-rust).

The binary and Docker smoke matrix (`smoke-binary.yml`) restores no caches: it
only pins Bun and runs dependency-free release scripts. Manual `rebuild` dispatches
still use `setup-mango` because they compile inside the job. The QA metrics job
consumes the frontend dist artifact and Check's evidence report, and restores
no cache.

`CI_CACHE_EPOCH` is the repository-wide emergency invalidation lever. It is an
Actions repository variable with a documented `v1` fallback, passed explicitly
to every `cache-scoped` call site. Composite actions cannot read the `vars`
context, so those callers must keep supplying `cache-epoch` rather than relying
on a composite default. `setup-mango` takes no epoch because it transfers no
cache. Increment the variable (for example, to `v2`) to force a clean miss after
suspected poisoning or a broken key rollout. Removing the variable returns
to `v1`; only do that for a benign rollback because old `v1` entries may still
exist.

Main pushes write reusable `main` keys. Pull requests first restore a matching
trusted `main` key (and, for a rotated family, their own `pr-<number>` chain),
then write only a `pr-<number>` primary key; fork permissions
may make that final save restore-only. Other trusted triggers use run-scoped
primary keys and can restore only `main` prefixes. Consequently, privileged
release jobs never restore a PR-produced cache. Cache paths contain dependencies
or rebuildable intermediate state only—distribution and QA artifacts keep their
separate upload/download policies above.

## Verification Checklist

Before merging, run:

```bash
bun run check
bun run test
# Local check, coverage and build gate:
bun run verify
```

`bun run verify` runs `check → test --coverage → build --all` and stops at the
first failure. Its coverage phase does not schedule the protocol TypeScript
tests; add `bun run protocol:test --ts-only` to cover them. The ordinary
`bun run test` unit phase includes that protocol suite.

Relevant changes still require the full Rust and protocol contributor gates:
use the [Rust workspace validation](#rust-workspace-tests) and the protocol's
`bun run protocol:check && bun run protocol:test` commands. The TypeScript-only
complement does not replace Rust, feature-powerset or interop qualification.
Run browser and binary smoke separately with `bun run test --e2e` and
`PLATFORM=linux-x64 bun run scripts/test-build.ts` on matching runners.
