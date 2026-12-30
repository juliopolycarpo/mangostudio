<div align="center">
  <img
    width="1200"
    height="475"
    alt="GHBanner"
    src="https://github.com/user-attachments/assets/b9f25ec1-2619-44a6-af6a-00e8f6fb2731"
  />
</div>

# MangoStudio

[![CI](https://github.com/juliopolycarpo/mangostudio/actions/workflows/ci.yml/badge.svg)](https://github.com/juliopolycarpo/mangostudio/actions/workflows/ci.yml)
[![Release](https://github.com/juliopolycarpo/mangostudio/actions/workflows/release.yml/badge.svg)](https://github.com/juliopolycarpo/mangostudio/actions/workflows/release.yml)

AI-powered image generation and chat studio supporting Gemini, OpenAI-compatible, Anthropic, DeepSeek, and ChatGPT models.

Extend the agent without touching the codebase:

- **Agent Skills** — drop reusable instruction packs (plus bundled files and scripts) into a skills directory; MangoStudio advertises them to the model and loads each one on demand. See [`docs/reference/skills.md`](docs/reference/skills.md).
- **MCP servers** — connect [Model Context Protocol](https://modelcontextprotocol.io) servers over stdio or HTTP and expose their tools to the agent, namespaced per server and scoped by per-agent allowlists. See [`docs/reference/mcp.md`](docs/reference/mcp.md).

> 🇧🇷 [Leia em Português](docs/pt-br/README.md)

## Install

Run MangoStudio without cloning the repository. Every channel ships the same
prebuilt binary and verifies downloads
against `SHA256SUMS` where applicable.

| Channel                | Command                                                                                                                                 |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| npm / bun              | `npm i -g mangostudio` / `bun add -g mangostudio`                                                                                       |
| Homebrew (macOS/Linux) | `brew install juliopolycarpo/tap/mangostudio`                                                                                           |
| Scoop (Windows)        | `scoop bucket add juliopolycarpo https://github.com/juliopolycarpo/scoop-bucket` then `scoop install mangostudio`                       |
| Cargo                  | `cargo install mangostudio` (full app; see [launcher details](crates/mangostudio-launcher/README.md))                                   |
| Docker                 | `docker run -d --name mangostudio -p 3001:3001 -v mango-data:/data -e BETTER_AUTH_SECRET="<secret>" ghcr.io/juliopolycarpo/mangostudio` |
| Manual                 | Download from [GitHub Releases](https://github.com/juliopolycarpo/mangostudio/releases/latest), verify with `SHA256SUMS`                |

For Docker, replace `<secret>` with at least 32 random characters, for example from
`openssl rand -base64 32`, and keep the value: the container does not start without it, and a new one
signs everyone out. The data is in the `mango-data` volume. Stop with
`docker stop -t 20 mangostudio`, so running replies can finish. See
[Docker deployment](docs/operations/deployment.md#docker).

The prebuilt app needs no local Rust compiler. `cargo install mangostudio` compiles the launcher
and requires Rust 1.100.0 or newer and a C compiler. See the
[Rust support and release policy](docs/reference/releasing.md#rust-support-and-releases) when
upgrading from Rust 1.96 or 1.97.

Quick start through the published package (Node.js 18+ on PATH for its wrapper):

```bash
bun add -g mangostudio
mangostudio serve           # run the installed server in the foreground
```

Checked on 2026-10-22: the `latest` package is `0.1.1`; an isolated Linux install
ran `mangostudio --version` successfully. That stable CLI uses `serve`; the
`setup`, service and upgrade commands described below are available in newer builds.
Configure an auth secret of at least 32 characters before serving when the installed
version does not offer interactive setup.

The standalone executable needs neither Node.js nor Bun. The package command is a
JavaScript wrapper with a Node shebang and `engines.node >=18`; installing it with
Bun does not remove that PATH requirement. Explicitly running
`bun /path/to/mangostudio/bin/mangostudio.js <command>` is also supported; see
[the wrapper guide](packages/cli/README.md).

On Alpine (musl), use the matching manual release archive and install `libstdc++`
(`apk add libstdc++`). The package wrapper has no musl package.

In newer builds, `setup` is the one command a fresh install needs: it generates an auth secret if
none exists, asks whether to keep the hub running across logout, starts it (or
reuses one already running), and opens it. Over SSH it prints the address and a
port-forward line instead of pretending to open a window. `mangostudio serve`
and `mangostudio service install` remain the direct equivalents.

The first time you sign in, the browser opens a short setup flow — folder,
toolchain, who answers, and one real question in your own project. Every step is
skippable and re-runnable from **Settings → General**. See
[`docs/guides/first-run.md`](docs/guides/first-run.md).

On Windows, use the package channel with Node.js 18+ or Scoop (see the table).
The Cargo channel installs a [small launcher](crates/mangostudio-launcher/README.md)
that downloads a checksum-verified archive on first run.

**Stable installer availability (2026-10-22):** the latest GitHub release,
`v0.1.1`, contains platform archives and `SHA256SUMS`, but no `install.sh` or
`install.ps1`. The `releases/latest/download/install.*` URLs cannot install it.
Scripts in `scripts/install/` and current release automation do not establish
that those assets exist in an older release. Use a package channel above or
[manual extraction](docs/operations/deployment.md#manual-binary-deploy).
The website copies are not recommended here without functional evidence for
the selected script/archive pairing.

### Upgrade

`mangostudio upgrade` (alias `update`) works out how the binary was installed
and either upgrades in place or hands the job to the tool that owns it:

| Installed via                | Upgrade                                                                                                              |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| Shell / PowerShell installer | `mangostudio upgrade` — also `--canary`, `--canary <sha7>`, `--version x.y.z`, `--rollback`, `--check`               |
| npm / bun / pnpm             | `npm i -g mangostudio@latest` (`bun add -g` / `pnpm add -g`); `mangostudio upgrade --yes` runs it on macOS and Linux |
| Homebrew                     | `brew upgrade mangostudio` (stable only)                                                                             |
| Scoop                        | `scoop update mangostudio` (stable only)                                                                             |
| Cargo                        | `cargo install mangostudio --locked`                                                                                 |
| Docker                       | `docker pull ghcr.io/juliopolycarpo/mangostudio:<version>` and recreate the container                                |

The hub checks for a newer release once a day; `mangostudio status`,
`mangostudio doctor` and the "This machine" page say when one exists, and the
page can apply it from the hub's own machine. `[updates] check = false` in
`config.toml`, `MANGO_UPDATES_CHECK=false`, `NO_UPDATE_NOTIFIER`, `DO_NOT_TRACK`
or `CI` turn the check off.

`mangostudio` is a single-binary CLI that manages one local server:

```bash
mangostudio serve [host|port|host:port] # foreground (default localhost:3001)
mangostudio serve lan:3001 -d           # background (logs to ~/.mango/logs/)
mangostudio service install # keep it running across logout and reboot
mangostudio status         # show the running instance
mangostudio restart        # restart it the way it was started
mangostudio logs -f        # follow the server log
mangostudio stop           # graceful shutdown
mangostudio doctor         # environment diagnostics
```

Run `mangostudio` with no arguments for the full command list. See
[`docs/reference/cli.md`](docs/reference/cli.md) for details.

On first run, `mangostudio serve` can generate a strong `BETTER_AUTH_SECRET` and store it in `~/.mango/.env` or `~/.mango/config.toml`.
Set provider keys such as `GEMINI_API_KEY` when you are ready to use hosted models. Optional runtime settings include `API_HOST`, `API_PORT`, and `DATABASE_PATH`.
See [`mangostudio`](packages/cli/README.md) for the full environment.
For container deployment details, see [`docs/operations/deployment.md`](docs/operations/deployment.md#docker).

## Prerequisites (development)

- [Bun](https://bun.sh/) at the version in [`.bun-version`](.bun-version) —
  select the matching [official release](https://github.com/oven-sh/bun/releases)
- Rust 1.100.0 or newer via [rustup](https://rustup.rs/) (`curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh`). The hub launches
  Local as the cargo-built `mangostudio-runtime`, and `rust-toolchain.toml` pins the version
  rustup installs on first build.
- One or more API keys or sign-in capable accounts for supported providers
  (Gemini, OpenAI-compatible, Anthropic, DeepSeek, ChatGPT)

## Develop from source

1. Clone the repository:

   ```bash
   git clone <repo-url>
   cd mangostudio
   ```

2. Install dependencies:

   ```bash
   bun install
   ```

3. Start the development servers:

   ```bash
   bun run dev
   ```

   This first runs `cargo build -p mangostudio-runtime --locked` — the Local runtime the hub spawns —
   then starts one server at `http://localhost:3001` (Elysia + Kysely/SQLite) that also
   builds and serves the React frontend. There is no separate frontend port. Without cargo it
   stops and prints the rustup one-liner; set `MANGOSTUDIO_RUNTIME_BINARY` to use a binary you
   already built instead.

## Connector Configuration (Secrets)

MangoStudio has a flexible multi-connector system for managing multiple API keys with different persistence levels.

### Supported Persistence Methods

1. **OS secret store** — Native secure storage via `Bun.secrets`. Recommended for maximum security.
2. **config.toml** — Stores keys in `~/.mango/config.toml`. Ideal for sharing keys across instances or CLI tools.
3. **.env file** — Adds variables to the `~/.mango/.env` file.

### How to Configure

Go to the **Settings** page in the MangoStudio interface to add and manage connectors.

For each connector, you can enable or disable specific models (e.g., Gemini 2.5 Flash, Gemini 2.0 Flash Image). MangoStudio automatically selects the correct connector based on the active model in the chat.

### Supported Providers

| Provider          | Credential                                  | Notes                                         |
| ----------------- | ------------------------------------------- | --------------------------------------------- |
| Gemini            | API key                                     | Text and image models                         |
| OpenAI            | API key                                     | Optional organization/project IDs             |
| OpenAI-compatible | API key + base URL                          | Custom compatible endpoints                   |
| Anthropic         | API key                                     | Claude text models                            |
| DeepSeek          | API key                                     | First-class reasoning provider                |
| ChatGPT           | Browser sign-in with a ChatGPT subscription | Stores rotating tokens in the OS secret store |

### Terminal Sync

You can manually add keys to `~/.mango/config.toml`:

```toml
[gemini_api_keys]
personal = "your-key-here"
work = "another-key-here"
```

MangoStudio will sync these keys automatically the next time the Settings page is loaded or a generation is requested.

Keys you write by hand are shared by every user of the hub. A key that a user adds in Settings
with the `config.toml` method belongs to that user only: the hub also lists its name in a second
table, for example `[gemini_api_keys_private]`, and never shares a key listed there, even after its
connector or its owner's account is gone. To share such a key, delete its line from that table once
the connector no longer exists.

### Cursor

Cursor is **not** a connector. It runs as an external agent — pick it in the composer's runner
selector and it uses your own Cursor CLI login, rules and MCP configuration. The
MangoStudio-owned Cursor provider is deprecated; existing connectors stay editable but no longer
run turns. See [docs/providers/cursor.md](docs/providers/cursor.md).

### ChatGPT Subscription Connector

The **ChatGPT** provider uses browser sign-in instead of an API key. It starts a
temporary callback server on port `1455`, stores rotating OAuth tokens in the OS
secret store, and uses the models available to the signed-in ChatGPT plan. See
[docs/providers/chatgpt.md](docs/providers/chatgpt.md) for details and remote-host
port-forwarding notes.

## Project Structure

```
mangostudio/
├── .mango/            # Example configuration templates only
│   └── config.toml.example
├── apps/
│   ├── api/
│   │   └── src/
│   │       ├── lib/                # Config, runtime paths, SPA guard
│   │       ├── modules/            # Domain modules (DDD-inspired)
│   │       │   ├── chats/          # application/ domain/ http/ infrastructure/
│   │       │   ├── messages/       # application/ domain/ http/ infrastructure/
│   │       │   ├── generation/     # application/ domain/ http/ infrastructure/
│   │       │   ├── connectors/     # application/ domain/ http/ infrastructure/
│   │       │   ├── app-settings/   # application/ http/ infrastructure/
│   │       │   ├── provider-settings/  # application/ http/ infrastructure/
│   │       │   ├── tool-settings/  # application/ http/ infrastructure/
│   │       │   ├── prompt-rules/   # application/ http/
│   │       │   └── attachments/    # application/ infrastructure/
│   │       ├── plugins/            # Auth guard, rate limiting, error handler
│   │       ├── services/           # AI providers, tools, secrets, generated images
│   │       │   ├── providers/      # Multi-provider implementations + core infrastructure
│   │       │   ├── tools/          # Tool registry + built-in tools
│   │       │   └── generated-images/  # Generated image file storage
│   │       └── db/                 # Kysely + SQLite + migrations
│   ├── frontend/
│   │   └── src/
│   │       ├── components/
│   │       │   └── ui/             # Design system (Button, Input, Card, Spinner, Toast, Toggle)
│   │       ├── features/           # Feature modules (chat, gallery, generation, settings, sidebar)
│   │       ├── hooks/              # React hooks (use-i18n, use-app-state, use-model-catalog…)
│   │       └── routes/             # TanStack Router pages
│   └── shared/
│       └── src/
│           ├── <module>/           # Per-module contracts + schemas (auth, chat, connectors…)
│           ├── streaming/          # SSE event types + schemas
│           ├── types/              # Domain types (provider, agent-events, gallery)
│           ├── i18n/               # pt-BR / en dictionaries + types
│           └── test-utils/         # Shared mock factories
├── docs/
│   ├── README.md                   # Docs hub and reading paths
│   ├── architecture/              # System design and cross-cutting runtime flows
│   ├── features/                  # Product-area implementation docs
│   ├── providers/                 # Provider guides and provider-specific notes
│   ├── reference/                 # API, testing, and feature maps
│   ├── guides/                    # Contributor task-oriented guides
│   ├── operations/                # Deployment and security
│   └── pt-br/                     # Curated Portuguese translations
├── package.json                    # Bun workspace root
└── tsconfig.json                   # Base TypeScript configuration
```

## Main Scripts

| Command                          | Description                                                    |
| -------------------------------- | -------------------------------------------------------------- |
| `bun install`                    | Install all workspace dependencies                             |
| `bun run dev`                    | Start all dev servers concurrently                             |
| `bun run dev --api`              | Start only the API dev server                                  |
| `bun run build`                  | Build the frontend for production                              |
| `bun run build --binary`         | Build the host's standalone binaries (hub + cargo runtime)     |
| `bun run check`                  | Run formatting, lint, typecheck, and code-health gates         |
| `bun run code-health`            | Run the standalone Knip unused code/dependency report          |
| `bun run code-health:production` | Check dependency placement in shipped workspaces               |
| `bun run test`                   | Run unit and integration lanes                                 |
| `bun run test --unit`            | Run unit suites only                                           |
| `bun run test:e2e:setup`         | Install Playwright Chromium for browser smoke tests            |
| `bun run test --e2e`             | Run the Playwright end-to-end suite (opt-in)                   |
| `bun run test --coverage`        | Run coverage collection across applicable workspaces           |
| `bun run test:scripts`           | Run cross-cutting automation tests under `scripts/`            |
| `bun run fix`                    | Apply Bun lint and formatting fixes                            |
| `bun run verify`                 | Local sequence: check, test --coverage, build --all            |
| `bun run clean`                  | Remove dist, local test reports, coverage, and build artifacts |

`verify` runs the local check, coverage and build sequence. Protocol TypeScript tests omitted by
coverage, full Rust/protocol gates and hosted smoke remain separate; see the
[validation checklist](docs/reference/testing.md#verification-checklist).

## Development Tooling

| Tool           | Scope                                               | Primary Functionality                              |
| -------------- | --------------------------------------------------- | -------------------------------------------------- |
| **Bun lint**   | JavaScript, TypeScript, JSX                         | Lint rules in `bunfig.toml`                        |
| **Bun fmt**    | Code, JSON, CSS, HTML, Markdown/MDC/MDX, TOML, YAML | Formatting rules in `bunfig.toml`                  |
| **Cycle scan** | JavaScript and TypeScript                           | Value, type-only and self-import cycles            |
| **lefthook**   | Git hooks (pre-commit)                              | Git hooks manager that runs checks on staged files |
| **Knip**       | Root and workspace entry graphs                     | Unused code and dependency detection               |
| **jscpd**      | All source files                                    | Copy/paste detection for code duplication alerts   |
| **bun:test**   | Every workspace's unit and integration tests        | Fast native test runner with LCOV coverage         |
| **Playwright** | End-to-end browser smoke tests                      | Chromium-based browser automation for auth flows   |

The Bun CLI uses the version pinned by this repository. Other tools remain installed as devDependencies; no global installation is required.

## Local Validation

### Git Hooks

A [lefthook](https://github.com/evilmartians/lefthook) pre-commit hook is installed automatically via `bun install` (through the `prepare` script). It runs lint and formatting in sequence on every `git commit`:

| Hook             | Trigger      | Files targeted                   | Command                                                 |
| ---------------- | ------------ | -------------------------------- | ------------------------------------------------------- |
| `bun-lint`       | `pre-commit` | JavaScript and TypeScript        | `bun lint --staged --fix --no-script --no-warn-ignored` |
| `bun-fmt`        | `pre-commit` | Supported code and documentation | `bun fmt --staged`                                      |
| `check-affected` | `pre-commit` | All staged files                 | `bun run check --staged --skip-format`                  |

Files that pass formatting are re-staged automatically. All hooks must succeed for the commit to proceed.

### Manual Checks

- `bun run check` — checks all workspaces and root policies; `bun run check --help` and [`scripts/check.ts`](scripts/check.ts) define the complete lane contract.
- `bun run check --staged` — only the workspaces touched by staged files (used by the pre-commit hook).
- `bun run check --changed` — only the workspaces changed vs `origin/main`.
- `bun run fix --staged` — auto-fix only the affected workspaces.

## Architecture

| Layer        | Technologies                                                                     |
| ------------ | -------------------------------------------------------------------------------- |
| **Frontend** | React 19, Bun bundler, Tailwind CSS v4, TanStack Router/Query                    |
| **API**      | Elysia, Better Auth, native rate limiting, DDD-inspired modular architecture     |
| **Database** | SQLite via Kysely (type-safe query builder)                                      |
| **AI**       | Multi-provider (Gemini, OpenAI, Anthropic, DeepSeek, ChatGPT, OpenAI-compatible) |
| **Runtime**  | Bun — no Node.js dependency                                                      |
| **i18n**     | Pure TypeScript dictionary in `@mangostudio/shared/i18n`                         |

## Editor Setup

Zed uses Bun fmt through its external formatter interface. VS Code exposes `lint` and `format` tasks; automatic formatting is disabled because Bun does not provide an editor language server. A Claude Code `PreToolUse` hook (`.claude/hooks/protect-generated.mjs`) blocks hand edits to generated files such as `CHANGELOG.md`, lockfiles, and `routeTree.gen.ts`, and names the command that regenerates them.

## Code Quality

`bun lint` and `bun fmt` are the repository's linter and formatter. Their rules, overrides and generated-file exclusions live in [`bunfig.toml`](bunfig.toml). See the [Bun tooling guide](docs/reference/bun-tooling.md) for lint coverage, migration notes and intentional differences from the previous tools.

### Circular Dependencies

`bun run check` includes a dedicated JavaScript and TypeScript graph scan for value, type-only and self-import cycles. It scans generated and gitignored source files, excluding dependency and repository cache directories. The scan remains separate from `bun lint` because Bun's import-cycle rule omits type-only imports. Dockerfiles are excluded from formatting; the remaining formatter and linter scope is configured in `bunfig.toml`.

### Copy/Paste Detection

Scanned via `jscpd` during CI (qa-gate). Configuration is defined inline in `scripts/qa-gate/collect/duplication.ts`.

## Design System

The frontend ships with a built-in design system under `apps/frontend/src/components/ui/`:

- **`Button`** — variants `primary`, `secondary`, `subtle`, `subtle-danger`, `danger`; `loading` prop
- **`Input`** — label, error message, spread of `InputHTMLAttributes`
- **`Card`** — flat surface with a hairline border
- **`Spinner`** — loading indicator with sizes `sm`, `md`, `lg`
- **`Toast`** — non-blocking notifications via `useToast()` hook
- **`Toggle`** — accessibility-first toggle switch

## Internationalization (i18n)

UI strings are centralized in `@mangostudio/shared/i18n`. Supports en (default) and pt-BR, with automatic detection via `navigator.language`.

```tsx
import { useI18n } from '@/hooks/use-i18n';

function MyComponent() {
  const { t } = useI18n();
  return <h1>{t.auth.loginTitle}</h1>;
}
```

The `Messages` type is inferred directly from the `pt-BR.ts` dictionary (`as const`). Adding a key without an English translation (`en.ts`, or `en-<name>.ts` for a feature's own keys) is a compile-time error.

## Documentation

- [`docs/README.md`](docs/README.md) — docs hub, audiences, and reading order
- [`docs/guides/contributor-quickstart.md`](docs/guides/contributor-quickstart.md) — fastest contributor onboarding path
- [`docs/architecture/continuation.md`](docs/architecture/continuation.md) — continuation architecture deep-dive
- [`docs/providers/development.md`](docs/providers/development.md) — provider integration guide
- [`docs/reference/cli.md`](docs/reference/cli.md) — CLI commands and install channels
- [`docs/reference/releasing.md`](docs/reference/releasing.md) — release runbook and distribution channels
- [`docs/reference/testing.md`](docs/reference/testing.md) — testing strategy and harness rules
- [`docs/reference/agent-playbooks.md`](docs/reference/agent-playbooks.md) — feature-by-feature file maps
- [`.github/CONTRIBUTING.md`](.github/CONTRIBUTING.md) — contribution guidelines

## Standalone Build Notes

`bun run build:binary` compiles the hub with Bun native AOT and runtime trimming, embeds the frontend, and stages the cargo-built `mangostudio-runtime` beside it under `.mango/out/<platform>/`. The default target matches the running Bun's OS, architecture and libc; a foreign `--platform` fails before frontend or runtime work. For cross-compilation, explicitly select `--compiler bytecode` and supply prebuilt Rust runtimes with `--runtime-dir <dir>` (see [releasing](docs/reference/releasing.md#how-the-runtime-binary-is-built)).

- The database is persisted at `~/.mango/database.sqlite` by default.
- Frontend assets are embedded into the executable at build time.

## License

This project is licensed under the [MIT License](LICENSE).
