# Classification Labels

Every pull request must carry at least one `area:` or `type:` label, and every issue should
carry exactly one `type:` label plus a `status:` label. This page is the full taxonomy behind
those rules.

## What enforces what

[`.github/labeler.yml`](../../.github/labeler.yml) is the canonical map from changed-file
globs to labels. The `Labeler` workflow runs job `label`, named `Apply path-based labels`;
its `Verify classification labels` step fails a PR with no `area:` or `type:` label. The
required API check context on `main` is `Apply path-based labels`, not the step's name —
see [`ci.md`](./ci.md#branch-protection--required-checks).

On each push to a PR by an author other than Dependabot, the workflow removes labels defined
in the map when no changed file still matches them. At 3,000 or more changed files, the
labeler skips adding and removing path-based labels because GitHub's file list may be
truncated. Manually add an `area:` or `type:` label and rerun the check if the PR has no
classification. Labels outside the map, including
manual-only types, remain untouched. Dependabot PRs keep their configured ecosystem labels,
which can classify dependency updates beyond the changed-file map.

PR ownership routing runs as a later step of the same job (one runner wait per push, not two): it
assigns the author and requests reviews from prior committers of the PR's changed files
(base-branch history), so it needs no per-label owner config. It skips draft PRs, runs again on
`ready_for_review`, and is `continue-on-error`: a routing failure shows as a warning annotation
and never fails `Apply path-based labels`.

For issues, `area:` labels are optional but encouraged when the affected area is clear — they
carry the same routing signal as on PRs. The `issue-triage.yml` workflow enforces the
`type:`/`status:` part: it adds `status: needs triage` on open when no `status:` label is
present, and applies `status: needs author` plus a one-time comment when an **open** issue has
zero or multiple `type:` labels. Closed issues are left alone so label cleanup does not re-nag.

## `area:` (where)

- `area: build` — `scripts/**`, `.mango/**`, `apps/api/src/lib/{config,runtime-paths}.ts`, `tsconfig*.json`, `turbo.jsonc`, `cliff.toml`, root `Cargo.{toml,lock}`, `.cargo/**`, `rust-toolchain.toml`, `.bun-version`, `Dockerfile*`, `.dockerignore`
- `area: cli` — `apps/api/src/cli/**`, `apps/api/src/index.ts`, `apps/api/src/server/**`, `apps/api/src/lib/{server-state,mango-paths}.ts`, `crates/mangostudio-launcher/**`, `packages/cli/**`
- `area: tooling` — `bunfig.toml`, `lefthook.yml`, `.editorconfig`, `.gitattributes`, `.gitmessage`, `.gitignore`, `.vscode/**`, `.zed/**`, `knip.json`, `rustfmt.toml`, `.claude/**`, `.cursor/rules/**`, `.agents/skills/**`
- `area: db` — `apps/api/src/db/**`
- `area: docs` — `docs/**`, `*.md` at the root and under any app, package, crate or `scripts/`, `LICENSE`, `.github/**/*.md`, issue/PR templates
- `area: frontend` — `apps/frontend/**`
- `area: api` — `apps/api/**`
- `area: shared` — `apps/shared/**`
- `area: runtime` — hub/runtime contracts and implementations, including the protocol specification, SDKs and scripts; [the `area: runtime` block](../../.github/labeler.yml) owns the exact globs
- `area: git` — `apps/api/src/modules/{git,github}/**`, `apps/frontend/src/features/workspace/**`, `apps/shared/src/{git,github}/**`
- `area: auth` — auth entry points + `tests/browser-smoke/auth-flow.spec.ts`
- `area: chat` — `apps/api/src/modules/{chats,messages}/**`, `apps/frontend/src/features/chat/**`, `apps/shared/src/chat/**`
- `area: generation` — `apps/api/src/modules/generation/**`, `apps/frontend/src/features/generation/**`, `apps/frontend/src/services/generation-service.ts`, `apps/shared/src/generation/**`
- `area: gallery` — generated-image API + storage + frontend gallery
- `area: providers` — provider adapters, `apps/shared/src/catalog/**`, model catalog hook
- `area: connectors` — connector modules, secret store, `apps/shared/src/connectors/**`
- `area: settings` — app/provider/tool settings modules + frontend settings
- `area: tools` — tool registry, tool settings, `apps/shared/src/tool-settings/**`
- `area: skills` — `apps/api/src/modules/skills/**`, `apps/frontend/src/features/settings/skills/**`, `apps/shared/src/skills/**`
- `area: mcp` — `apps/api/src/services/mcp/**`, `apps/api/src/modules/mcp-servers/**`, `crates/mangostudio-runtime-cold/src/mcp/**`, `apps/frontend/src/features/settings/mcp/**`, `apps/shared/src/mcp/**`
- `area: i18n` — `apps/shared/src/i18n/**`
- `area: components` — `apps/frontend/src/components/**`

## `type:` (what)

- `type: ci` — `.github/{workflows,actions,codeql,labeler.yml,dependabot.yml,CODEOWNERS,release-allowed-signers}`
- `type: dependencies` — `package.json`, `bun.lock`, `deny.toml`, `patches/**` (also auto-applied by Dependabot for the `bun`, `github-actions`, `cargo`, and `docker` ecosystems)
- `type: test` — `**/*.{test,spec}.{ts,tsx}`, `scripts/tests/**`, `tests/**`, `playwright*.config.ts`, `.config/nextest.toml`
- `type: refactor` — manual, mirrors the `refactor` Conventional Commit type
- `type: perf` — manual, mirrors the `perf` Conventional Commit type
- `type: docs` — manual, mirrors the `docs` Conventional Commit type
- `type: security` — manual, security-sensitive changes
- `type: hardening` — manual, defensive work closing a class of bugs
- `type: chore` — manual, maintenance that fits no other type
- `type: bug`, `type: feature`, `type: migration`, `type: question` — manual / issue-template defaults

## `ci:` (how CI runs)

Applied by hand to a pull request; no glob and no workflow applies it, and it does not
count as an `area:` or `type:` classification. Create it once in the repository's label
settings before first use.

- `ci: full` — restores the full lane set on a Dependabot pull request, which otherwise runs a light set that its gates refuse to merge. Add it, then comment `@dependabot rebase`; if Dependabot replies that the pull request is up to date, use `@dependabot recreate`, or "Re-run all jobs" on CI, Cargo Shim and Protocol CI. See [`ci.md`](./ci.md#light-lane-set-for-dependabot-pull-requests)

## `status:` (issues only)

Issues carry exactly one `status:` label. No glob applies these — `issue-triage.yml` seeds the
first one and maintainers move it by hand from there.

- `status: needs triage` — default on open (issue templates and the `issue-triage.yml` backstop)
- `status: needs author` — waiting on the reporter; also applied automatically when an open issue has zero or multiple `type:` labels
- `status: accepted` — triaged and agreed, not started
- `status: in progress` — actively being worked on
- `status: blocked` — accepted but waiting on something external

## Adding or moving a label

Keep new labels and glob moves in sync between `.github/labeler.yml`, `.github/dependabot.yml`,
and this page. `scripts/tests/labeler.unit.test.ts` asserts that the `area:`/`type:` label set
documented here matches the one defined in `.github/labeler.yml` (plus the manual-only labels
above), so a label added to one and not the other fails the test by name. The glob text on each
bullet, the `ci:` section and the `status:` list are **not** asserted — keep those accurate by
hand. `scripts/lib/lane-mode.ts` owns the `ci: full` name; `lane-mode.unit.test.ts` checks that
both language versions of this page spell it.

## Related

- Required checks and aggregate gates: [`ci.md`](./ci.md)
- Contributor workflow: [`../guides/contributor-quickstart.md`](../guides/contributor-quickstart.md)
