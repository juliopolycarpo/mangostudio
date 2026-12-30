# Environment Manager

MangoStudio can tell a non-expert what their machine is missing, install or update it with one
click on Linux, macOS and Windows, and make sure the toolchain it chose is the one every spawned
process actually runs with: the shell tool, the terminal, vendor agent CLIs and the installers
themselves. The surface lives under **Environments** and describes whichever machine the
`environmentId` search param names; the hub's own machine is `local`.

## Where things run

| Concern                                                                          | Owner                                  |
| -------------------------------------------------------------------------------- | -------------------------------------- |
| Detecting toolchains, version managers and agent CLIs                            | Runtime (`crates/mangostudio-runtime`) |
| Building the environment a spawned process starts with (`commands/toolchain.rs`) | Runtime (`crates/mangostudio-runtime`) |
| Storing and validating the per-environment toolchain selection                   | Hub (`apps/api`)                       |
| Recipes, guards, audit rows, prerequisite findings, the setup checklist          | Hub (`apps/api`)                       |
| Rendering cards, the picker and the checklist                                    | Frontend                               |

## Setup checklist

Environments → Overview opens with a **Setup** section for people who do not know what a
version manager is. Each row is a finding with the remedy that clears it:

- Git installed (on Windows, `git.install.windows` runs `winget install --id Git.Git`);
- a Node LTS that is neither below MangoStudio's floor nor past its support window;
- Bun, marked optional;
- at least one agent CLI installed **and signed in**;
- the hub running as a user service, on the Local environment only.

Nothing here adds an endpoint. The section reads the same queries the Toolchains, Agents and
This machine tabs already own, so the checklist cannot disagree with `mangostudio doctor`.

## Removing an environment

An environment that a chat or an MCP server uses cannot be removed: `DELETE /api/environments/:id`
answers 409 with `reason: "still-used"`, and `GET /api/environments/:id/usage` names the first five of
each with the totals. The removal dialog lists them and opens a chat from its name.

A chat with messages keeps its environment. Its folder, the file checkpoints behind undo and its
vendor session belong to that machine, so the way to free the environment is to delete the chat. A chat
without messages can be given another environment in its header, and an MCP server in its form.

## Toolchain selection

Every environment carries a selection, `{ node: 'auto' | <path>, bun: 'auto' | <path> }`,
stored in `environment_toolchains` keyed by `(userId, environmentId)`. The Local environment is
virtual, so `local` is a sentinel key here exactly as it is for install runs, and there is no
foreign key to `environments`. Deleting an environment removes its row in the same transaction.

- `PUT /api/environments/:id/toolchain` writes one or both fields. A path is accepted only when
  the environment's own probe reported an installation at exactly that path; anything else is
  a 422 that names the expected values and the received one. An environment that cannot be
  probed answers 503.
- Every listed environment includes its `toolchain`; absent reads as `auto` for both.
- The Toolchains tab offers **Use this version** on every Node and Bun installation and **Back
  to automatic** once one is pinned; the effective line says what spawned processes run with.

The hub resolves the selection and sends it on every spawn method — `shell.run`,
`install.run`, `terminal.open` and `external-agent.open`. The runtime's `commands/toolchain.rs` builds
the base environment once per spawn: at most one directory per runtime is put first on `PATH`,
and when it came from nvm, fnm or Bun's own folder, `NVM_DIR`, `FNM_DIR` or `BUN_INSTALL` names
that folder. A variable of the hub that names a missing nvm or fnm folder is replaced. A Windows pin is stored as the probe's canonical `\\?\C:\...` path
and goes on `PATH` as `C:\...`, because `npm` and `npx` do not run from the first form. Each consumer then applies its own secret policy on top.

`auto` means "what a login shell would see", computed without executing any profile: nvm's
`default` alias (including `lts/*` chains and the listing-based aliases `node`, `stable` and a
bare major), then fnm's `default` alias, then the well-known directories the scanner already
knows. On Windows that includes `%ProgramFiles%\nodejs`, because the Node MSI edits the machine
`PATH` and a runtime that is already running never sees that edit. A selection is omitted for
a runtime whose manifest does not advertise `features.toolchain`; such a peer keeps its own
`PATH` exactly as before.

The Node and Bun runtime statuses carry that answer as `autoSelection`: `reason`
(`manager-default`, `well-known-directory` or `inherited-path`), the prepended `dir`, and the
`installationPath` of the probed installation it lands on. It comes from the same resolution
that builds a spawn's `PATH`, so the card's "Processes run …" line names the installation
processes get rather than the one the inherited `PATH` happens to put first. The probe searches
`dir` as well, so a Node that nvm installed is listed even when the hub's own `PATH` lacks it (a hub
that runs as a service, or was already up). The pages then count it as installed and show its version.

A terminal shell runs the user's startup files after that environment is in place, and an `nvm
use`, `fnm env` or `volta` line in them rewrites `PATH`. When a selection resolves to directories,
`terminal.open` therefore launches the shell through a shim (`terminal/shell_init.rs`) that runs
the usual startup first and puts the pinned directories back in front:

- **bash (Linux):** `--rcfile` on a shim that sources `~/.bashrc`, then prepends. A macOS bash
  stays a plain `-l` login shell with no shim: `--rcfile` is ignored by a login shell, and
  replacing `-l` would lose `login_shell`, the `-bash` `$0`, `logout` and `.bash_logout`. macOS
  bash therefore does not get the re-pin (macOS's default shell is zsh).
- **zsh:** `ZDOTDIR` points at a shim directory holding only `.zshenv`. It restores the user's
  original `ZDOTDIR` (or unsets it) at once, sources the user's `.zshenv`, and registers a
  one-shot `precmd` hook that prepends before the first prompt. `/etc/zshrc`, `.zprofile`,
  `.zshrc` and `.zlogin` are read by zsh itself from the real `ZDOTDIR`, so `HISTFILE`,
  `.zcompdump`, oh-my-zsh and p10k never see the shim, and the pin lands after profile `PATH`
  rewrites. If `/etc/zshenv` or `/etc/zsh/zshenv` mentions `ZDOTDIR`, the shim could be
  bypassed, so that host keeps the plain launch.
- **PowerShell:** `-NoExit -Command` prepends after PowerShell has loaded `$PROFILE`.

Shims live in a private directory under the OS temp directory and are removed when the session
ends; nothing is written to the user's home. Bash and zsh on a Windows host keep the plain launch.
The pin is applied once (zsh: at the first prompt, so a command run before it sees the
profile's `PATH`): a hook that re-runs per directory (`fnm env --use-on-cd`)
can still move the selection when the user `cd`s.

## What the scanner knows

Each installation carries a `pathSource`: `nvm`, `fnm` and `volta` come from the
version-manager classification (fnm's Windows default root `%APPDATA%\fnm` and macOS root are
recognised without `FNM_DIR`); `scoop` and `mise` are detect-only, matched by layout
(`scoop\shims`, `scoop\apps\nodejs*`, `mise/shims`, `mise/installs`) so the card offers the
copy-only update instead of the winget install on top of them; `bun` is Bun's own installer; `winget` is not visible by path,
because winget's MSI and the nodejs.org MSI both land in `Program Files\nodejs`, so a Windows
probe asks `winget list --id OpenJS.NodeJS.LTS --exact` once per scan and marks the match. A
probe that times out leaves the installation as `system`; the exit-code allowlist on the winget
recipes makes an install offered on top of a winget Node harmless.

`git`, `fnm` and `winget` are probed as runtimes (`winget` only on Windows targets). fnm is also
a version manager with the same status shape as nvm: managed versions, the `default` alias, the
current version and LTS status per version. Cursor's CLI is found under its current binary name
`agent` as well as the older `cursor-agent`.

A `prerequisite-missing` finding names a recipe this machine would offer and the tool it needs
but does not have. Nothing installs winget itself, so its remedy is a link to App Installer on
the Microsoft Store, rendered with the copy-only shape rather than a run button. A remedy is a
bare URL and never a sentence: it is interpolated into a localized finding message, so prose put
there would reach a pt-BR reader in English, and the frontend only renders a remedy as a
followable link when the whole value is a URL.

## Recipes

The recipe table is described in [`environment-installs.md`](../architecture/environment-installs.md).
What matters for this page:

- **Windows Node** defaults to winget's `OpenJS.NodeJS.LTS` (install and upgrade; the `.LTS`
  package tracks the current LTS _line_, so an upgrade crosses majors when Node promotes a new
  one). **fnm** is the second, helper-managed Node manager: installed through winget on Windows,
  driven on every platform through `fnm install` and `fnm default` only — never `fnm use`, which
  needs a shell hook a service-launched runtime would not see. Every other Node installation
  (nvm-windows, Volta, a nodejs.org MSI, Scoop, mise) is detected, never managed: the card lists
  it with its source and its update action is copy-only.
- **Agent CLIs** (Claude Code, Codex, Cursor and Antigravity) install with the vendor's own script,
  fetched and run from a prepared file. Antigravity's is `https://antigravity.google/cli/install.sh`
  with bash on Linux and macOS and `https://antigravity.google/cli/install.ps1` on Windows, exactly
  as its [getting-started page](https://antigravity.google/docs/getting-started) documents; no flag
  is added. Its binary is `agy`, and its update runs `agy update`. The installer's `agy install`
  step appends `PATH` to the shell profiles (`~/.bashrc` and `~/.profile` on bash) and edits the
  Windows user `PATH`; the recipe lists those among what it writes.
- **Update and uninstall** exist for Bun, Claude Code, Codex, Cursor and Antigravity. A recipe
  MangoStudio runs must have a vendor-documented shape; Codex, Cursor and Antigravity do not
  document an uninstall, so those three are listed as copy-only commands with the reason beside
  them. Antigravity's removes only the `agy` binary and leaves `~/.gemini`, which the Gemini CLI
  shares. A runnable uninstall is offered
  only when the binary that actually runs is one the recipe's own `writes` cover — the file it
  deletes, or a file inside a directory it deletes. A Homebrew Bun or a package-managed `claude` is
  detected and updated, never uninstalled from here, because that step would remove a different
  installation (or none) and still report success. Copy-only uninstalls stay visible whatever the
  provenance: they remove nothing themselves. Bun's uninstall removes the **default** root
  (`~/.bun`) and proves a `bin/bun` is inside it first; `$BUN_INSTALL` is deliberately not expanded,
  because it is a prefix rather than the Bun directory and a machine pointing it at a shared
  location would turn the step into a delete of that whole tree. Tracked in #1011.
- **First install**: "Install Node" on POSIX without nvm runs `nvm.install`, then
  `nvm.node.install` and `nvm.node.set-default`; with nvm present it runs only the last two.
  The `set-default` step is there because `nvm install` and `fnm install` keep a `default` alias
  that already exists, even one pointing at a removed version. On Windows the winget default is
  one step; the fnm alternative is three when fnm is absent (`fnm.install`, `fnm.node.install`,
  `fnm.node.set-default`), or the last two when fnm is already installed. On POSIX, fnm is installed by `fnm.install.official` and shows
  up in the Node card as an installable manager, but nvm stays the default for a first install. One confirmation lists the chain, with one console per step.
- **Node update**: an outdated effective nvm/fnm Node runs that manager's `node.install`
  followed by `node.set-default`, so the new LTS becomes effective. Winget uses only
  `winget.node.update`; installations managed elsewhere keep their own update instructions.
  See `apps/frontend/src/features/environments/format.ts` and the first-install/update cases in
  `apps/frontend/tests/unit/features/environments/setup-checklist.test.ts`.

## CLI mirror

`mangostudio env install <recipe>` and `mangostudio env update <recipe>` call the same install
service and stream the same log to the terminal, and `mangostudio env toolchain` reads or writes
the same selection as the picker, for people on SSH. See [`cli.md`](../reference/cli.md).

## Deferred

Node managers beyond winget LTS and fnm (nvm-windows v2 once it has a winget id) are tracked in
[#1011](https://github.com/juliopolycarpo/mangostudio/issues/1011).
