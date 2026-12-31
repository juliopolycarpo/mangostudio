# Environment Install Security

MangoStudio can install or update supported runtimes and agent CLIs from its authenticated API.
This is an intentionally narrow execution surface: requests select a code-owned recipe rather
than supplying a command.

## Enabling Installs

Environment installs are disabled by default. Enable them with either:

```toml
[environments]
installs_enabled = true
```

or:

```sh
MANGO_ENV_INSTALLS_ENABLED=true
```

Enable this only for a MangoStudio process running on the same machine as its user. The setting
does not override the local-surface checks below.

`POST /api/machine/config` is a one-click alternative to hand-editing the file: it writes
`installs_enabled = true` into `config.toml` (creating the `[environments]` table if the file has
none, keeping every other key and the comments), then reloads the config and reports the effective value. It is
gated by the same loopback-only guard as every other machine action (`evaluateMachineActionGuard`),
so it is refused with 403 from anywhere but a browser on the hub's own machine. If `.env` or the
process environment still overrides `installs_enabled` (`MANGO_ENV_INSTALLS_ENABLED`), the file is
written anyway but the response reports `applied: false` and `reason: "env-override"`, so the page
never claims a switch moved when it did not.

## Guard Model

Every recipe preview reports whether execution is allowed and, when it is not, every reason that
blocked it. Which conditions apply depends on which machine the install would run on, because the
two questions are genuinely different.

### The hub's own machine (`local`)

- The server binds to a loopback address, unless it is a standalone binary launched by the user.
- The request's socket peer is loopback. Forwarded client-IP headers are never trusted for this
  decision.
- The process is not running in a container. `/.dockerenv` and `MANGO_CONTAINER` both block
  installs; the result is resolved once into `environments.container` by
  `apps/api/src/lib/config.ts`, so it is visible wherever configuration is reported.
- Environment installs are explicitly enabled.

### Any other environment

The loopback checks are **not reused**. They ask "is the person driving this hub sitting at the
machine that would be written to", and for a remote environment the answer is no by construction —
applying them would refuse every remote install for a reason that names the wrong machine.

What replaces them:

- Environment installs are explicitly enabled (the same global switch).
- The environment carries `allowInstalls`, a per-environment opt-in stored in the `environments`
  table and off on arrival. It is a column rather than part of the transport config because it is
  the hub's policy about a machine, not part of how to reach one.

**Two gates, intersected, and a refusal always names which side said no.**
`environment-not-trusted` and `disabled` are different switches in different places; someone who
flips one has to be told when the other is still closed. The toggle lives on the environment's card
under Environments.

Blocked recipes remain useful: the response includes a shell command the user can review, copy,
and run themselves — on the machine it names.

## Recipe Boundary

Recipe IDs, platforms, expected writes, network use, timeouts, environment overrides, and argv
builders are code constants in
`apps/api/src/modules/environments/domain/install-recipes.ts`. The API accepts only the closed
recipe-ID union.

Most recipes accept no input. The nvm and fnm version operations accept only `lts`, `latest`, or
one to three numeric version components. The value is revalidated at the recipe boundary and
passed as a positional argument to constant shell source, or as one argv element to the manager's
binary; it is never interpolated into script text. nvm is loaded directly from its detected
`nvm.sh`, so the user's login profile is not executed; fnm is driven only through `fnm install`
and `fnm default`, never `fnm use`, which needs a shell hook.

A recipe that invokes the tool itself (`bun upgrade`, `claude update`, `codex update`,
`agent update`, every `fnm` call, every `winget` call) spawns the **absolute path** the
requirement resolution found, because a runtime started by a service has a `PATH` that never saw
the tool. Recipes may declare `acceptedExitCodes` for exits that mean success: winget answers an
already-current package with `-1978335189` (`0x8A15002B`, "no applicable upgrade"), which is not
a failure MangoStudio should report as one.

### fnm on POSIX

`fnm.install.official` (Linux and macOS) fetches fnm's own `.ci/install.sh` at a release tag
(`v1.39.0`) and pins its SHA-256 digest, the same way `nvm.install` does. The id differs from the
winget `fnm.install` because `requires` is per recipe: the winget one needs winget, this one needs
nothing, and the two never share a platform. It runs the verified file as
`bash -c <constant script> mangostudio-install <file>` so that the script can pick the install
directory and the file path stays a positional argument:

- `--skip-shell`: the script never appends to `.bashrc`, `.zshrc` or fish's `conf.d`.
- `--install-dir`: a non-blank `FNM_DIR`, else the first folder that exists of `~/.local/share/fnm`,
  `~/.fnm` and `~/Library/Application Support/fnm`, else the first of them. This is the order of fnm
  itself and of `fnm_root_candidates` in the runtime's detector, so the next probe finds the binary
  and its Node versions with no shell restart. The script's own default would also honour
  `XDG_DATA_HOME`, which detection never reads.
- `--force-install`: on macOS the script otherwise runs `brew install fnm`, and the binary lands in
  a Homebrew prefix. It is a no-op on Linux. The script prints a reminder about it; that is expected.
- `--release v1.39.0`: the script otherwise downloads the latest fnm binary, so the binary is pinned
  to the same tag as the script. The binary zip is not digest-checked, only the script.

The script needs `curl` and `unzip`; it prints which one is missing and exits 1. As with nvm there
is no uninstall recipe, and fnm has no update recipe yet. Bumping the pin means changing the tag
and digest together: fetch the script at the new tag and run `sha256sum` on it.

### Copy-only recipes

A recipe MangoStudio runs must have a vendor-documented shape; the audit row is the promise. A
recipe whose vendor documents no such shape (`codex.uninstall`, `cursor.uninstall`, `antigravity.uninstall`) has no argv
and is previewed with `runnable: false` and `unrunnableReason: 'vendor-undocumented'`: the
copyable command is the whole offer, and `start` refuses it.

The command removes the program and nothing else. Read the vendor's current install scripts before
changing one: `~/.cursor`, `~/.codex` and `~/.gemini` hold settings and sign-ins, and Cursor workers
keep their logs and artifacts next to the versions in `~/.local/share/cursor-agent`
(`%LOCALAPPDATA%\cursor-agent` on Windows), so only `versions` and the commands go.

### Windows

The same table serves win32. Script installers (Bun, Claude Code, Codex, Cursor, Antigravity) declare a
per-platform download, `.ps1` on Windows, and run as
`powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File <file>`. Node comes from
winget's `OpenJS.NodeJS.LTS` (`winget.node.install`, `winget.node.update`) with
`--exact --silent --accept-package-agreements --accept-source-agreements --disable-interactivity`;
fnm from `winget install --id Schniz.fnm`; Git from `winget install --id Git.Git`. `winget` is a
probed prerequisite and nothing installs it: a missing winget is a `prerequisite-missing` finding
whose remedy is App Installer on the Microsoft Store. The runtime forwards the Windows keys
PowerShell and the installers need (`SystemRoot`, `ComSpec`, `PATHEXT`, `USERPROFILE`,
`LOCALAPPDATA`, `APPDATA`, `ProgramFiles`, …) on win32 only.

Two facts about the winget Node package are accepted on purpose: it is a per-machine MSI declared
`elevatesSelf`, so Windows shows a UAC prompt no flag suppresses, and the `.LTS` package tracks
the current LTS _line_, so an upgrade crosses majors when Node promotes a new one. What has **not**
been verified on a real host: whether the UAC prompt reaches the user when the installer is
spawned from the runtime's hidden window, what happens from a service session with no
interactive desktop, and whether `winget install` over a nodejs.org MSI takes its "found an
existing package, trying to upgrade" path. The recipes are marked runnable on the documented
behaviour; the audit row and the bounded log are what to read if a machine disagrees.

## Downloaded Installers

Official script installers have a prepare step before execution:

1. Fetch the code-owned HTTPS URL through `apps/api/src/lib/safe-fetch.ts`, allowing only HTTPS
   redirects. Every hop, including the first, is checked against the same address policy used for
   provider base URLs, so a hijacked installer host cannot redirect the server onto a loopback,
   private, unique-local, or link-local endpoint.
2. Stream the response through a size bound before allocating the complete body.
3. When the recipe pins a digest (an immutable URL such as a tagged nvm or fnm release), refuse a body
   whose SHA-256 differs, naming both digests.
4. Reject empty or implausibly small responses, oversized responses, HTML, and content without a
   shell shebang — or, for a PowerShell installer, without any PowerShell token.
5. Keep the bytes in the hub's memory and return the resolved origin URL, byte size, and SHA-256
   digest for confirmation.
6. Bind the script to the authenticated user, environment, platform, recipe, and validated input
   for ten minutes. Starting a different request cannot reuse it.
7. Send the script to the target's runtime in the `script` field of `install.run`, with its
   extension (`sh` or `ps1`). Local takes the same path as every other environment.
8. The runtime writes it to `mangostudio-installer-<random>/installer.<extension>` in its own temp
   directory, readable only by its account, and adds that path to the argv as the last argument:
   `bash <file>`, `sh <file>` or `powershell … -File <file>`. It removes the directory when the run
   ends, whether by success, failure, cancellation or timeout. A runtime killed mid-run can leave
   one behind.

A script is at most 2 MiB (`INSTALL_SCRIPT_MAX_BYTES`): the hub stops the download there and the
runtime refuses a bigger one, so the request stays far below the protocol's 16 MiB frame limit.

The preview and the audit row show `<downloaded-installer>` where the path goes, because only the
runtime knows it.

MangoStudio never pipes a live network response into a shell.

### Runtimes from before `installScript`

A runtime that accepts `script` announces `installScript: true` in its manifest. An older one
ignores the field and would start the interpreter with no script, so the hub never sends it. Every
recipe with a download is then previewed with `runnable: false` and
`unrunnableReason: 'runtime-outdated'`, `prepare` and `start` answer 409 with the command to copy,
and the install relay checks the manifest once more before it sends the request.

## Where Execution Happens

The hub decides _whether_; the runtime does the spawning. `install.run` carries an argv the hub
already built from a code-defined recipe — nothing is interpolated on the far side — and the child's
output travels back on the `install.output` `evt` stream keyed by the run id. The hub relays those
frames onto the SSE stream a browser reads, so the browser contract is unchanged in shape; only the
host that produced the bytes moved.

Two records, two owners, deliberately: the audit row, the recipe resolution, the TTL and the
decision to run at all stay hub-side, while the bounded raw log is written on the machine that
produced it. Cancellation crosses as `install.cancel` rather than a signal, because the child
belongs to the other side.

Recipes are platform-checked against the **runtime's** platform, not the hub's. A Linux recipe is
offerable from a Windows hub when the environment is a WSL distribution; that is the point.

## Execution Limits

The runtime starts the argv with stdin disabled and stdout/stderr piped. It forwards only the
runtime path/home/temp/XDG variables, the proxy and certificate variables, the version-manager roots, and the
small set of code-owned recipe overrides (nvm's `PROFILE`, Codex's `CODEX_NON_INTERACTIVE`) —
read from _its_ environment, not the hub's. The `PATH` it starts from is the spawn environment
described in [`environments.md`](../features/environments.md), so an installer sees the same Node
and Bun every other spawned process does. Connector tokens, API keys, GitHub tokens, and other
credential variables are withheld.

Each run has:

- a recipe-specific timeout followed by `SIGKILL`;
- explicit cancellation through the cancel endpoint, and only that. A run outlives the request
  that started it, so closing the page or dropping the log stream never kills an installer
  mid-write;
- a combined one-MiB output and log-file cap with a truncation event;
- one active process per recipe ID, with same-user duplicate requests attaching to that run;
- one active recipe per runtime per machine: while `bun.update` runs, `bun.uninstall` is refused with
  `409 INSTALL_RUNTIME_BUSY` and `details.{runtimeId,runningRecipeId,runningRunId}`, whichever tab asks;
- raw line-by-line SSE output, followed by refreshed runtime, version-manager, or agent status;
- a user-scoped audit record containing the argv the hub built, timestamps, terminal status, exit code,
  and truncation state.

Audit metadata is stored in `environment_install_runs` on the hub. Bounded logs are written by the
machine that ran the installer: `~/.mango/logs/installs/<runId>.log` on the hub's own machine, and
under the runtime's own home elsewhere. Each machine keeps its newest 50 and removes older ones when
another install starts.

## Shell Profiles and Recovery

MangoStudio does not directly edit `.bashrc`, `.zshrc`, or another shell startup file. An official
third-party installer may do so as part of its documented behavior. The automatic nvm recipe
sets `PROFILE=/dev/null` to suppress that mutation, and the fnm recipe passes `--skip-shell`. Bun and nvm recipe previews instead return
their canonical profile lines, whether the complete block is already present, and the profile
paths where it was detected. This lets the UI offer an inspectable copy action without returning
unrelated profile contents or modifying a file.

The Antigravity scripts end by running the installed binary's `agy install` step. It appends a
`PATH` block to `~/.bashrc` and `~/.profile` (observed with `SHELL=/bin/bash`; the zsh file is not
verified) and edits the Windows user `PATH`. The recipe keeps it, without the documented
`--skip-path`, so `agy` is on the user's terminal `PATH`, and declares those files in `writes`.

Third-party installers are not transactional. Cancellation, timeout, or failure can leave a
partial tool installation, and MangoStudio does not claim to roll it back. The audit record and
bounded raw log are the source of truth for diagnosis and recovery with the tool's own
instructions.

A run is `running` only while the process that spawned it holds it in memory. If the server stops
mid-install, the row is settled as `interrupted` on the next read — not `failed`, because the
installer may well have completed. The replay of a finished run always ends with a terminal
event, so a reconnecting client never waits on a stream that has nothing left to send.

## API Surface

- `GET /api/environments/install/recipes` previews recipes and guard results. Takes an optional
  `environmentId` query parameter; omitted means the hub's own machine.
- `POST /api/environments/install/prepare` fetches and inspects a script installer. Takes an
  optional `environmentId` in the body.
- `POST /api/environments/install` starts or attaches to a run. Takes an optional `environmentId`
  in the body.
- `GET /api/environments/install/:runId/log` streams run events as SSE.
- `POST /api/environments/install/:runId/cancel` requests cancellation.
- `GET /api/environments/install/runs` returns the authenticated user's audit history.
- `POST /api/machine/config` writes `[environments] installs_enabled = true` into `config.toml`.
  Loopback-only, see "Enabling Installs" above.
