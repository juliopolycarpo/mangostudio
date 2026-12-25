# Canary source qualification

The source qualifier (`qualifyCanarySource` in `scripts/lib/canary-validation.ts`)
validates a frozen CI run before distribution promotion. The three `canary.yml`
jobs that approve or publish run it inside `scripts/ci/prepare-canary-approval.ts`,
which also recovers an existing approval or resolves the run's distribution. Its
evidence receipt is part of the approval and of the `qualification_json` output.
Neither publishes packages or releases.

When any step refuses, the job log has one line that starts with `Canary approval
refused:` and holds the cause itself, with the recovery where there is one. URLs
and credentials in it are redacted, and a very long text loses its middle.

## Required producers

| Workflow                            | Required successful jobs                                                                                                                                          |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `.github/workflows/ci.yml`          | `CI Gate`, `Distribution / Build immutable distribution`, all six native `Smoke — Binary / Binary <platform>` legs, and `Smoke — Container / Container transport` |
| `.github/workflows/cargo-shim.yml`  | `Cargo Shim Gate` when the push touches its qualification paths                                                                                                   |
| `.github/workflows/protocol-ci.yml` | `Protocol Gate` when the push touches its protocol paths                                                                                                          |
| `.github/workflows/codeql.yml`      | `Analyze (javascript-typescript)` on every main push; `Analyze (rust)` and `Analyze (rust, windows)` on the SHA, or a covering earlier analysis (see below)       |

Each run must belong to this repository and its expected workflow ID/path, use
`push` on `main`, name the selected SHA, and finish successfully. The qualifier
never accepts a bare `Gate` check from an unknown producer. The CI gate owns its
remaining mandatory checks and skip rules. Main pushes always run distribution
and smoke. Binary smoke's manual-rebuild `Runtime` job may skip because main
consumes prebuilt targets; native Linux smoke also exercises glibc and musl
containers. Container transport covers Docker and Podman with both variants.
The PR-only release dry run, Dependency Review and classification jobs, and
periodic qualification workflows are outside the required main validation set.

The complete CI workflow must succeed. A failed light-runtime cache seed therefore
disqualifies the source even if `CI Gate` passed. This strict policy preserves the
seed's PR-cache function and does not reinterpret a failed workflow as green.

## Source window

Canary selects its source only among successful `main` push CI runs created in
the last 30 days, the retention of main publication bundles. Qualification
reads the frozen run directly and has no window of its own: a recovered or
restored older run still qualifies if its evidence has not expired. See
[Canary channel](releasing.md#canary-channel) for the selection rules.

## Partial reruns and compatibility

For each job name, the qualifier takes the newest producer attempt no later than
the frozen successful run attempt. Earlier successful jobs may be reused by a
partial rerun. A newer failed, cancelled, skipped or pending producer blocks
qualification. Gate and smoke evidence cannot predate a rebuilt distribution.
The qualifier reads the exact frozen successful attempt. A later rerun cannot
substitute mutable run metadata or future producer jobs for that approval. A
response naming a different run or attempt than the frozen endpoint is rejected.

Producer contracts are checked against the selected source. The CI, distribution,
binary smoke, container smoke, Cargo Shim, Protocol CI and CodeQL workflow files
must have the same bytes as the qualification revision. Matching job names do not
prove matching coverage. An incompatible source fails with an explicit reason:
wait for a successful main CI run at a commit with the current workflows, or
review and update this compatibility policy.

A missing path-filtered sibling is allowed only after a complete, nondivergent
comparison from the exact push event's `before` SHA proves irrelevance. The caller
must first verify an immutable, source-associated CI push-context receipt before
supplying that SHA as `pushBeforeSha`.
This input is trusted evidence from the artifact verifier, never a user-selected
workflow dispatch value. The helper does not establish artifact trust itself.
Legacy runs without that receipt require both sibling runs. A preceding observed
CI run cannot prove the push boundary: an intervening push can skip CI or its run
can be deleted, and a later revert can hide the selected push's relevant paths.

An authenticated comparison with an explicit empty file list proves no net path
changes and permits the filtered siblings to be absent. A missing file list does
not establish that proof.

The whole push range matters, including both sides of renames; the head commit's
first parent alone is insufficient. The qualifier uses the canonical Cargo Shim
and Protocol predicates. If those predicate files differ at the selected source,
if the exact push range is unknown/divergent, or if GitHub's 300-file comparison
limit could truncate it, both siblings are required conservatively. An existing
sibling run is checked even when its path filter was irrelevant. The CodeQL run
and its JavaScript analysis are always required.

The two CodeQL Rust analyses follow a separate rule, because `codeql.yml` skips
them on a main push whose Rust inputs match an earlier analysis. The qualifier
accepts either both Rust jobs succeeded on the SHA, or both skipped and covered.
It never trusts the run's own skip decision. Instead it reads main's code
scanning analyses (`GET /code-scanning/analyses?ref=refs/heads/main`, newest
first, at most five pages), keeps commits whose `CodeQL` analyses from the
`analyze-rust` job have no upload error in both `/language:rust` and
`/language:rust/windows`, and tries the newest five. Those rows only nominate
candidates, because an uploader chooses a row's ref, commit and category. A
candidate counts only with Actions evidence: a completed `codeql.yml` run in
this repository on `main` for that exact SHA (push, schedule or manual dispatch)
whose latest attempt has `Analyze (rust)` and `Analyze (rust, windows)` both
successful, from a workflow file with the qualification revision's bytes. A
candidate covers the SHA when it is the SHA itself, or when the compare API shows
a complete linear range (either direction, both sides of
renames, and in halves when it is over GitHub's 300-file limit) with no path matching `CODEQL_RUST_PATTERN`. The comparison is against the last analyzed commit, never
the push's parent: a superseded main run can leave a Rust change without an
analysis, and the next commit then differs from the last analyzed one by that
change. A skipped, uncovered SHA is rejected, as is any lookup failure, a partial
Rust verdict (one leg ran, one skipped) and a source whose `scripts/lib/ci-lanes.ts`
differs from the qualification revision. The receipt records the outcome in
`codeqlRust`. This lookup needs `security-events: read` in the three `canary.yml`
jobs that qualify.

Cargo Shim and Protocol CI follow the same rule when the lane did not run in
full on the SHA: no run exists because the push range proved it irrelevant, or
Protocol CI's run skipped its compiled jobs (`TypeScript`, `cargo-deny`,
`Schema equality and round trip`) for a push that touched only prose guides. The
push path filter compares only the push's own range, so a Rust change whose run
was cancelled or failed does not force the next push to rerun them, and a green
Protocol Gate over a skipped matrix validates nothing earlier. Such a SHA counts
only when a main commit covers it: the qualifier reads one page each of the
workflow's newest successful `push` and `workflow_dispatch` runs on `main`
(`status=success`, newest 20 per event; a page without an event filter would
also hold pull request runs from a fork's `main`) as nominations, merges them by
run number and tries the newest five distinct commits. A failed read of either
page rejects the SHA. A candidate needs Actions evidence, as above, restricted to those two
events (a dispatch runs every job of both workflows): a completed run for that
exact SHA on `main` in this repository, from a workflow file with the
qualification revision's bytes, whose latest attempt has `Cargo Shim Gate`
successful (Cargo Shim), or `Protocol Gate`, `TypeScript`, `cargo-deny` and
`Schema equality and round trip` successful (Protocol CI). It covers the SHA
when it is the SHA itself, or when a complete linear compare in either
direction (longer ranges read in halves, both sides of renames) matches no Cargo Shim
relevance path (`QUALIFICATION_PATHS`) or compiled protocol path
(`needsCompiledProtocolValidation`, the predicate `protocol-ci.yml` itself uses;
the known prose guides are not compiled paths). A SHA whose lane has no covering
commit is rejected, as is any failed or malformed lookup. To recover, re-run the
cancelled or failed run of the newest relevant commit on `main`, dispatch the
workflow on `main` while main has no newer relevant change, or land a relevant
change. The receipt records the outcome in `laneCoverage` (`cargo` and
`protocol`, each with `ranOnSource` and a reason); receipts without it predate
the rule. A lane whose run on the SHA ran every evidence job needs no earlier
run.

Every one of the source run's eight `Distribution / Runtime / Runtime <platform>`
jobs must be visible and successful. A job that ran the `Use reused runtime base`
step reused an unstamped base (see the releasing guide). Canary then requires
exactly one `runtime-reuse-<platform>-<run>-<digest>-<sha256>` artifact of that
run, unexpired and created inside the window of that job's latest attempt (a
record an earlier attempt left under another producer's name is not counted),
and requires its producing run, read as attempt 1, to be a `ci.yml` push to
`main` of this repository, an ancestor of the source, with a successful build
job for that platform in that attempt and no change to a runtime input path
between the two. A later re-run of the producer does not affect this. A missing, duplicate or
malformed record, or a producer that fails any check, rejects the source. The
receipt records the outcome in `runtimeReuse` (`reused` with digest, binary
SHA-256, producing run and commit, and `built`); the publication evidence
re-checks it, and receipts without it predate the rule.

Authentication failures, failed API calls, malformed pages and missing mandatory
results fail closed. The receipt records source identity, job IDs and attempts,
sibling run IDs, and the relevance reason for the publication summary.
