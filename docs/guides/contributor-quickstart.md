# Contributor Quickstart

Use this guide when you want the shortest path from clone to a validated change.

## 1. Set Up

You need [Bun](https://bun.sh/) at the version in [`.bun-version`](../../.bun-version)
(select the matching [official release](https://github.com/oven-sh/bun/releases))
and Rust 1.100.0 or newer from [rustup](https://rustup.rs/)
(`curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh`). The hub launches Local as
the cargo-built `mangostudio-runtime` binary, and `rust-toolchain.toml` pins the version rustup
installs on first build.

```bash
git clone <repo-url>
cd mangostudio
bun install
```

Optional local config:

```bash
mkdir -p ~/.mango
# -n keeps a config you already have
cp -n .mango/config.toml.example ~/.mango/config.toml
cp -n .mango/.env.example ~/.mango/.env
```

In PowerShell:

```powershell
New-Item -ItemType Directory -Force "$HOME\.mango" | Out-Null
if (-not (Test-Path "$HOME\.mango\config.toml")) {
  Copy-Item .mango\config.toml.example "$HOME\.mango\config.toml"
}
if (-not (Test-Path "$HOME\.mango\.env")) {
  Copy-Item .mango\.env.example "$HOME\.mango\.env"
}
```

The example has no auth secret. `bun run dev` generates one the first time you run it in a terminal
and asks where to store it.

## 2. Run The App

```bash
bun run dev
```

It runs `cargo build -p mangostudio-runtime --locked` first, so Local has a binary to launch; set
`MANGOSTUDIO_RUNTIME_BINARY` to use one you already built instead. API tests that reach Local
need the same binary.

It uses your own `~/.mango`, with your chats and settings. Once a branch with a new migration has run
there, older code refuses the database; the [backup guide](../operations/backup.md#database-copies-made-before-an-update) says how to restore the
copy made before the migration, which lacks what you wrote since.

One server, one URL — the API builds and serves the frontend:

- App and API: `http://localhost:3001`

Nothing watches the frontend. After editing a frontend file, rebuild it and refresh the
browser — there is no HMR, so a refresh is needed either way:

```bash
bun run --filter @mangostudio/frontend build
```

## 3. Know Where To Start

- Read [`../../AGENTS.md`](../../AGENTS.md) for repository rules and routing.
- Use [`../reference/agent-playbooks.md`](../reference/agent-playbooks.md) when you need a feature-by-feature file map.
- Use [`../reference/testing.md`](../reference/testing.md) before adding or changing behavior.
- Use [`../architecture/overview.md`](../architecture/overview.md) for the workspace and module layout.

## 4. Git Hooks

A [lefthook](https://github.com/evilmartians/lefthook) pre-commit hook is installed automatically during `bun install`. It runs these checks on every commit:

| Check           | Trigger      | Files targeted                   | Fails commit on                                                      |
| --------------- | ------------ | -------------------------------- | -------------------------------------------------------------------- |
| Bun lint        | `pre-commit` | JavaScript and TypeScript        | Lint errors                                                          |
| Bun fmt         | `pre-commit` | Supported code and documentation | Formatting errors                                                    |
| Affected checks | `pre-commit` | All staged files                 | Workspace validation and relevant repository-wide code-health errors |

Formatted files are re-staged automatically. The affected-check command is
`bun run check --staged --skip-format`: it runs workspace lint, import-cycle and type checks,
plus relevant repository-wide checks. Formatting is handled by the preceding hooks. Dockerfiles
are excluded from formatting. The affected-check step is skipped during merge or rebase.
[`lefthook.yml`](../../lefthook.yml) owns the hook configuration.

## 5. Common Commands

```bash
bun run check
bun run test
bun run verify   # local sequence: check → test --coverage → build --all
bun run build
```

The first `bun run check` in each checkout or worktree needs network access: it downloads the
pinned workflow lint tools from GitHub into `.mango/artifacts/tools/`.

`verify` omits the protocol TypeScript test suite from its coverage phase; add
`bun run protocol:test --ts-only`. Rust, full protocol checks and hosted smoke have separate
commands in the [validation checklist](../reference/testing.md#verification-checklist).

Targeted lanes:

```bash
bun run test --unit
bun run test --integration
bun run test:e2e:setup  # install Chromium before the first e2e run
bun run test --e2e
bun run check --staged    # only workspaces touched by staged files
bun run fix --staged      # auto-fix only affected workspaces
```

## 6. Daily Workflow

1. Start from the nearest route, component, hook, service, or contract.
2. Trace one layer outward instead of reading the whole repo.
3. Keep changes scoped to one concern.
4. Run `bun run check` after each change set.
5. Before handoff or PR, run `bun run verify` (or `bun run check && bun run test` for a lighter pass).

## 7. PR Automation

Pull requests are classified by `.github/labeler.yml`, and the same `labeler.yml` job then assigns you as the owner and requests reviews from contributors who have previously committed to the files your PR changes. Both run automatically — there is no per-label routing config to update when adding labels or onboarding contributors. See [`../reference/labels.md`](../reference/labels.md) for the label taxonomy and when to add one by hand.

## 8. Related Docs

- [`../../.github/CONTRIBUTING.md`](../../.github/CONTRIBUTING.md) for contribution policy and commit rules
- [`../reference/api.md`](../reference/api.md) for endpoint mapping
- [`../operations/deployment.md`](../operations/deployment.md) for standalone builds
