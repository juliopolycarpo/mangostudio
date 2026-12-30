# Releasing

MangoStudio ships as standalone binaries (GitHub Releases), as a Docker image on
GHCR, as an npm CLI (`mangostudio`), via a Homebrew tap, via a Scoop bucket
(Windows), and through crates.io (`cargo binstall mangostudio` or
`cargo install mangostudio`). The changelog is generated from Conventional
Commits with [git-cliff](https://git-cliff.org) at release preparation and
enforced at tag time; nothing here is hand-edited.

## Two trains, one repository

This page is the **application's** release train: bare `v*` tags,
`.github/workflows/release.yml`, and the root `CHANGELOG.md`.

The Mango Protocol releases separately from the same repository — `protocol-v*` tags,
`.github/workflows/protocol-release.yml`, the `protocol-release` environment, and
`packages/protocol/CHANGELOG.md`. The two never move together, and nothing below applies to it.
See `packages/protocol/AGENTS.md`. The tag prefixes are what keep the workflows apart:
`release.yml` triggers on an anchored `v*.*.*`, which `protocol-v0.2.1` cannot match.

One consequence worth knowing: the protocol arrived through a merge of an unrelated root with its
original SHAs, so this repository has two disjoint histories. `bun run changelog` scopes its
full-history modes past the import boundary (`PROTOCOL_IMPORT_TIP` in `scripts/lib/protocol.ts`),
because a path rule cannot separate them — the imported commits carry the upstream tree's
root-relative paths.

## Rust support and releases

Rust source builds and new Rust crate releases use a single minimum of Rust 1.100.0. The single
shared minimum was introduced at 1.99.0, replacing the workspace's stable-minus-two floor of
1.97.0 and the launcher's 1.96.0 exception, and now moves to 1.100.0. Every stable crate inherits
the root workspace's `rust-version`, and the development pin is also 1.100.0. It applies to the
published `mangostudio` launcher and `mango-protocol` Rust SDK as well as the unpublished runtime
crates. The external-agent SDK keeps its own minimum and release policy.

Users building the launcher with Rust 1.99 or older must update their compiler before installing
a release that contains this minimum:

```bash
rustup toolchain install 1.100.0 --profile minimal
cargo +1.100.0 install mangostudio --locked
```

Source contributors can let rustup install `rust-toolchain.toml`'s compiler. Remove or update an
older `RUSTUP_TOOLCHAIN` override or explicit `cargo +1.99.0` (or older) selection. Downstream
Rust SDK consumers must also update their CI and local compiler before adopting a release with
the new minimum. Previously published crate metadata stays unchanged; a consumer that needs an
older compiler can keep a published version whose `rust-version` supports it. The TypeScript SDK
and users of prebuilt app binaries acquire no local Rust compiler requirement. `cargo binstall`
does not compile when it finds a matching prebuilt archive, but compiling its fallback launcher
requires Rust 1.100.0 or newer.

The launcher keeps the application version and bare `v*` release train. The Rust SDK keeps the
protocol package version and `protocol-v*` train; sharing a compiler minimum does not combine
their versions. Treat this as an intentional source-compatibility change in the next application
and protocol release notes that ship it. Generate each changelog through its normal release
preparation and review that section for the Rust 1.100 requirement and migration. Select package
versions under the existing release rules. This change bumps no package version and changes no
wire version; generated changelogs are never edited by hand.

## Trusted release signer

Both application and protocol release workflows verify an annotated SSH-signed
tag at the checked-out commit before any tagged code runs or channel can publish.
The verifier, its Bun version and public policy come from protected `main`,
independently of the tag being authenticated.
The verifier runs in the trusted archive with automatic `.env` loading disabled,
so a candidate's Bun configuration cannot execute a preload before authentication.
The public policy in `.github/release-allowed-signers` trusts `julio@polycarpo.dev`, ED25519
fingerprint `SHA256:2dqX4aQDayJuTK97HAXfcMlVrcfuPEsatwTAn4sxDSo`, for Git
signatures. An unsigned tag, another signer, a missing policy or a tag pointing
at another commit fails the gate. The signed tag name must match the release
ref and requested version, so a signature cannot be reused under a different
name. A manual app release must target exactly `v<version>` as a tag ref.
Source verification bypasses cannot skip these checks.
Key rotation requires a reviewed update to the public policy; no private key is
stored in the repository. Existing ancestry checks and publication rerun
idempotency still apply. Release dry runs test temporary trusted, unsigned and
untrusted tags locally without publishing them.

## One-shot contract

With the secrets below set, releasing is `bun run release:prepare <version>`, one
commit, and a signed semver tag push (`v0.2.0`). The workflow validates version
lockstep and the pre-tag changelog, builds every artifact, and publishes each
channel independently. The tag ships its own `CHANGELOG.md` — nothing writes back
to `main` after the release.

| Secret                      | Used by                                                      | Scope                                                                                                                |
| --------------------------- | ------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------- |
| `NPM_TOKEN`                 | `npm-publish` (optional env)                                 | Legacy npm token only when `workflow_dispatch` sets `allow_legacy_npm_token=true`                                    |
| `DIST_REPOS_TOKEN`          | `homebrew`, `scoop`                                          | `release` environment secret — fine-grained PAT with contents read/write on the Homebrew tap and Scoop bucket        |
| `CARGO_REGISTRY_TOKEN`      | `cargo-publish` (optional)                                   | Legacy crates.io token used only when `workflow_dispatch` sets `allow_legacy_cargo_token=true`                       |
| _(built-in `GITHUB_TOKEN`)_ | `github-release`, `docker`, the canary channel, attestations | No extra setup — tag releases grant `packages: write` for GHCR and `id-token: write` for crates.io and npm OIDC auth |

### Pre-release tags

A tag carrying a semver pre-release identifier — `v0.2.0-rc.1`, `v1.0.0-beta.3`,
anything with a `-` — takes the same train and builds the same artifacts, but is
never published as _the current version_. `prepare` resolves the classification
once, and every channel reads that one output; nothing re-derives it.

| Channel         | Stable tag (`v0.2.0`)                           | Pre-release tag (`v0.2.0-rc.1`)                         |
| --------------- | ----------------------------------------------- | ------------------------------------------------------- |
| GitHub Releases | published; becomes Latest                       | published, marked pre-release and **not** Latest        |
| npm             | `latest` dist-tag                               | `next` dist-tag; `latest` stays on the last stable      |
| GHCR            | `:<version>`, `:latest`, `:bookworm`, `:alpine` | version-pinned tags only; the floating tags do not move |
| Homebrew tap    | formula updated                                 | skipped                                                 |
| Scoop bucket    | manifest updated                                | skipped                                                 |
| crates.io       | published                                       | published                                               |

The two skips are not omissions. The tap holds one formula and the bucket one
manifest, and neither `brew install mangostudio` nor `scoop install mangostudio`
can ask for a channel, so publishing a release candidate there would hand it to
every user of those channels. crates.io needs no gate at all: it excludes
pre-release versions from `cargo install` resolution itself, so the version is
published and only reachable by asking for it (`--version 0.2.0-rc.1`).

A stable tag moves Latest, the floating GHCR tags, the formula and the manifest only
while no newer stable release is out. Each job asks GitHub right before it publishes
(`scripts/release/newer-stable-release.sh`). A backport, or a re-run of a failed
`v0.2.0` job after `v0.2.1` shipped, leaves them where they are and logs a notice, and
`verify-homebrew` is skipped. npm needs a dist-tag for every publish and refuses an
implicit `latest` below the highest published version, so `npm-publish` publishes such
a release under `superseded`. `latest` does not move, and `verify-release` still finds
the release because it installs the exact version.

A stable release that is the newest sends no `make_latest` at all, and the REST API
defaults that to `true` for a newly published release. `gh`'s own `--latest` help
calls the default "automatic based on date and version"; that describes the
`make_latest=legacy` value, which `gh release create` has no way to send
(cli/cli#13828), so an older release has to pass `--latest=false` itself.

That marker is the one thing every stable consumer agrees on:
`scripts/install/install.sh` and `scripts/install/install.ps1` both resolve a
stable install through `/releases/latest`, and so does the hub's own update
check (`resolveStableLatestVersion` in
`apps/api/src/modules/updates/infrastructure/release-index.ts`). An `-rc` tag
published as a full release would be what a plain `curl … | bash` installs and
what every running hub is offered as an upgrade.

The pre-release row still pins the marker to `false` alongside `--prerelease`,
but as a restatement rather than the thing doing the work: `make_latest`'s own
contract is that "drafts and prereleases cannot be set as latest", so the
`prerelease` flag alone already keeps the release off `/releases/latest` — on
the create POST and on the draft→publish PATCH alike. Spelling both out keeps
the two questions — _how is this release labelled_ and _what does
`/releases/latest` resolve to_ — visible at the one call site that answers them.

Install a pre-release explicitly:

```bash
npm install -g mangostudio@next
docker pull ghcr.io/juliopolycarpo/mangostudio:0.2.0-rc.1
cargo install mangostudio --version 0.2.0-rc.1
```

For a standalone install, download the selected published pre-release's platform
archive and `SHA256SUMS`, then follow the
[manual deployment guide](../operations/deployment.md#manual-binary-deploy) with
that version and platform. Do not fetch its installer from `/releases/latest`:
the latest stable `v0.1.1` has no installer-script assets (checked 2026-10-22).

`brew` and `scoop` have no pre-release form, by the same constraint that skips
their jobs above.

Canary runs daily at 06:17 UTC from the latest successful push CI run on
`main` from the last 30 days and carries a curated asset subset. A pre-release tag is cut by hand
and publishes the full stable artifact set.

### `release` environment

Stable publish credentials live in the GitHub Environment named `release`, not
as free-floating repository secrets:

- **Deployment branches and tags:** restricted to tags matching `v*.*.*`.
- **Required reviewers:** none — a tag push still releases unattended.
- **Jobs that declare it:** `github-release`, `docker`, `npm-publish`,
  `homebrew`, `scoop`, and `cargo-publish`. Adding a new publish channel means
  joining this environment, not adding a repository secret.
- **Canary is excluded:** `.github/workflows/canary.yml` publishes daily from the latest
  green push to `main`, which the tag rule would block. It uses
  Trusted Publishing OIDC for workflow `canary.yml`, with environment `canary`.
- **Manual dispatch:** because the environment is tag-restricted, a
  `workflow_dispatch` run of `release.yml` must target a `v*.*.*` tag ref
  (`gh workflow run release.yml --ref v0.2.0`), not a branch.

### One-time setup checklist

Complete these once per fork or org before the first tag push:

1. Create the shared Homebrew tap [`juliopolycarpo/homebrew-tap`](https://github.com/juliopolycarpo/homebrew-tap) with a `Formula/` directory.
2. Create the shared Scoop bucket [`juliopolycarpo/scoop-bucket`](https://github.com/juliopolycarpo/scoop-bucket) with a `bucket/` directory.
3. Reserve the `mangostudio` crate name on [crates.io](https://crates.io) and generate an API token only if you need the temporary legacy fallback.
4. Configure crates.io Trusted Publishing for the existing `mangostudio` crate: crate **Settings -> Trusted Publishing -> Add -> GitHub**, repository owner `juliopolycarpo`, repository name `mangostudio`, workflow filename `release.yml`, and leave the environment field empty. The `cargo-publish` job declares `environment: release`, but crates.io configs with no environment still match — do not set an environment on the crates.io side unless you intentionally want to require one.
5. Create the `release` GitHub Environment (tag rule `v*.*.*`, no required reviewers) and add `DIST_REPOS_TOKEN` as an **environment** secret. Keep `NPM_TOKEN` in the environment only while the `allow_legacy_npm_token` dispatch escape hatch might still be needed. Keep `CARGO_REGISTRY_TOKEN` only while you still need the explicit `allow_legacy_cargo_token` dispatch escape hatch. After a green release through the environment, delete the repository-level `DIST_REPOS_TOKEN`.
6. After a release proves `cargo-publish` minted a Trusted Publishing token successfully, revoke and delete `CARGO_REGISTRY_TOKEN`. Do not leave a long-lived crates.io write token in the repository once OIDC is proven.
7. Configure two npm Trusted Publishing rows for every package below in npm package **Settings -> Trusted Publisher**. Both rows use owner `juliopolycarpo`, repository `mangostudio`, and allowed action `npm publish` (direct publishing must be enabled):
   - Stable releases: workflow filename `release.yml`, GitHub Environment `release`.
   - Canary: workflow filename `canary.yml`, GitHub Environment `canary`. Update the trusted publisher from `ci.yml` when enabling the daily workflow. The npm publishing job grants `id-token: write`.

   Create the `canary` GitHub Environment with deployment restricted to branch `main`, no required reviewers and no wait timer. The npm canary job declares this environment; no npm token secret is needed for its OIDC publication. This keeps daily green-main canary publication automatic.

   The maintained npm packaging inventory stages `mangostudio`, `@mangostudio/cli-linux-x64`, `@mangostudio/cli-linux-arm64`, `@mangostudio/cli-darwin-x64`, `@mangostudio/cli-darwin-arm64`, `@mangostudio/cli-win32-x64` and `@mangostudio/cli-win32-arm64`. Configure each package. See [npm's trusted-publishing requirements](https://docs.npmjs.com/trusted-publishers/).

   A new publisher configuration needs a successful publish within 48 hours; that first publish validates it. Recreate an expired configuration, since editing it does not restart the window. See [npm's publisher validation window](https://github.blog/changelog/2026-10-02-unvalidated-npm-trusted-publishing-configurations-now-expire/).

   Registry configuration is required separately from the repository workflow. Verify the first canary publication by checking all expected versions, the `canary` dist-tag and provenance. A passing local check or dry run does not verify npm authorization. After successful canary OIDC publication, remove the repository-scoped `NPM_TOKEN` if no other workflow uses it. Keep token publishing enabled only while the explicit stable-release legacy dispatch path is needed.

8. After the first green stable release through npm OIDC, remove the `release` environment `NPM_TOKEN` if you no longer need the legacy dispatch path.
9. After the first GHCR push, set the `ghcr.io/juliopolycarpo/mangostudio` package visibility to **public** in GitHub package settings.
10. No branch-protection tuning or extra token is required for the changelog: `CHANGELOG.md` lands on `main` in the release-prep commit (`bun run release:prepare`) **before** the tag is pushed, and the release workflow only verifies it is there.

## Release asset naming

Every downstream channel (Homebrew, Scoop, Cargo launcher, the install scripts
themselves) hardcodes these public asset names. Do not rename them without
updating every template and installer in the same release.

| Asset                                            | Notes                                                                                                                      |
| ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------- |
| `mangostudio-<version>-<platform>.tar.gz`        | Linux and macOS platforms (`linux-x64`, `linux-arm64`, `linux-x64-musl`, `linux-arm64-musl`, `darwin-x64`, `darwin-arm64`) |
| `mangostudio-<version>-<platform>.zip`           | Windows platforms (`windows-x64`, `windows-arm64`)                                                                         |
| `mangostudio-<version>-<platform>[.exe]`         | Raw hub binary (no archive) for direct download / one-liner installs                                                       |
| `mangostudio-runtime-<version>-<platform>[.exe]` | Raw runtime binary for WSL/SSH provisioning and remote one-liners                                                          |
| `mangostudio-<version>-frontend-dist.tar.gz`     | Frontend bundle only (`apps/frontend/dist`)                                                                                |
| `install.sh` / `install.ps1`                     | Canonical installers, copied verbatim (see below)                                                                          |
| `canary-manifest.json`                           | **Canary only.** Source commit, build time, and pair digests for that commit's release (see below)                         |
| `SHA256SUMS`                                     | Checksums for every asset above                                                                                            |

Each platform archive has a **flat root**: `mangostudio` (or `mangostudio.exe`),
`mangostudio-runtime` (or `mangostudio-runtime.exe`), and `README.md` — no nested
platform directory. The main binary embeds the frontend UI; no sibling asset
directory is required at runtime.

The raw binaries are the preferred source for pairing/install one-liners and for
hub-driven provisioning (WSL/SSH). Archives remain the fallback for older
releases and for installers that still consume the bundled layout:

```bash
curl -fsSL "https://github.com/juliopolycarpo/mangostudio/releases/download/v<version>/mangostudio-runtime-<version>-linux-x64" \
  -o mangostudio-runtime
echo "<sha256>  mangostudio-runtime" | sha256sum -c -
chmod +x mangostudio-runtime
```

The two binaries are one unit. MangoStudio resolves `mangostudio-runtime` as a
sibling of its own executable to run environments out of process, and the protocol
handshake refuses a version mismatch, so every channel — archives, npm platform
packages, and the Docker images — ships both from the same build. A channel that
carries only the main binary silently loses out-of-process environments.

`scripts/release/archive-assets.ts` assembles the full set; `scripts/lib/release-assets.ts`
defines the naming contract and is covered by unit tests.

`bun run build --binary` writes the standalone `README.md` last, only after every platform has
compiled and its runtime passed verification, and the archive step reads its absence as an unfinished
build: it stops naming the missing file and that build step rather than packaging what a failed
build left behind. A build deletes the README from an earlier run as it starts, so a stale one never
vouches for a build that failed.

### How the runtime binary is built

The hub uses Bun native AOT; `mangostudio-runtime` is the cargo binary from
`crates/mangostudio-runtime`. `distribution-build.yml` prepares the frontend and
binary smoke harness once and calls `.github/workflows/runtime-build.yml` for
the eight Rust targets in several calls: the Linux targets apart from macOS and Windows.
Each native hub producer starts when the prepared frontend and the Linux
runtimes are ready and runs:

```bash
bun run build:binary --hub-only --platform <matching-host> --reuse-frontend
```

Six producers run directly on matching Linux glibc, macOS and Windows x64/arm64
runners. Two more run in Alpine on matching Linux x64/arm64 runners for musl.
`scripts/compile-hub.ts` compiles the hub with `Bun.build`: AOT, trim with the
features of `scripts/lib/hub-trim.ts` removed, ESM, external source maps, and
minification in production, with the app's routes compiled by
[Elysia's build plugin](tooling.md#elysia-build-time-aot). A foreign native target fails before
frontend or runtime work. Shipping builds require native compiler records.
Bytecode remains an explicit fallback for standalone builds.

A Linux producer (glibc and musl) given `--require-aot-order` compiles the hub twice; `--production`
given explicitly does the same, and a plain local, smoke or test build does not. The first pass sets
`aotRecordOrder`; the build starts that binary in a throwaway home with an allowlisted
environment, drives the same request workload the footprint benchmark uses, stops it, and passes the
recorded file to the shipping compile as `aotOrder`. The order file numbers functions by
position, and Bun does not check that it belongs to the program (it warns only for a file that is
not an order file), so the build records from the binary about to ship and empties the order
directory first. If the recording hub does not start, does not write a file, writes one that is not
an order file, outlives its 120 s deadline, or Bun reports it could not use the file, a local build
warns and ships the hub without an order, and a required one fails so no hub ships without the
layout by accident. The recording binary is deleted after the shipping compile; the order file
stays in `.mango/aot-order/<platform>/`, its SHA-256 is `aotOrderSha256` in the compile receipt,
and the native hub artifact carries it. macOS and Windows producers compile once and log why.

`distribution-build.yml` takes the platforms that must record through `aot_order_platforms` (space
separated ids, or `all`; empty by default). `release.yml` passes `all`; `ci.yml` passes `all` for
pushes, because daily Canary promotes those bundles, and only `linux-x64` for pull requests, the hub
that the release dry run reuses.

A recording Linux hub runs with its platform's runtime beside it, so the order also covers the code a
hub runs once Local is attached. The hub job downloads `runtime-<source sha>-<platform>` into
`.mango/runtime-prebuilt` and passes that directory as `--aot-runtime-dir` (or `AOT_RUNTIME_DIR`); the
build places `<dir>/<platform>/mangostudio-runtime` beside the recording hub, and fails when the file
is missing or when the hub did not launch it as a child after the workload. The runtime must carry the
release version of the hub it runs beside, which the distribution's runtime call guarantees. Because
of that, the hub jobs `need` the two calls that build Linux runtimes (`runtime` for x64 and x64 musl,
`runtime-linux-arm64` for both arm64 targets, which its probe also waits for). The natively linked
macOS and Windows runtimes are their own call (`runtime-hosts`), so the slow Windows legs do not hold
the hubs back; only the packaging job waits for it. Replayed on 40 recent runs, that moves the
packaging job by a median of 13 s on a pull request and by none on a shipping-profile push; see
[runtime-metrics.md](runtime-metrics.md#hub-binary-aot-function-order) for the measurement.

`--reuse-frontend` accepts `apps/frontend/dist/build-info.json` only when both
the prepared build and checkout are clean, name the same HEAD and use the same
build mode. It retains the original build time and regenerates absolute embed
paths on each native host. Each producer uses a frozen dependency install from
the same source and lockfile. Native compilation uses the running Bun and its
runtime; it downloads no cross-target Bun runtime. `.bun-version` pins the released
Bun every host installs.

Each Rust producer records the source SHA, version, Cargo profile, and
executable digest. When a producer cross-links a runtime, a separate job on
the matching host runs that runtime's `--version` and records the result
against the same digest. The distribution build calls `runtime-build.yml` once
per cross-linked host plus twice for the rest (Linux, then macOS and Windows),
and the darwin-x64 and windows-arm64 probes
(`runtime-probe.yml`) each need only their own call, so they start when their targets are built instead of after the
slowest of the eight. The linux-arm64 probe has no job of its own: the `linux-arm64` `hub` entry
already waits for that call on the same ARM64 runner type, so it runs the same
three steps (download, verify gnu and musl, upload the receipts) after its hub build and before its
upload. A wrong version fails that hub, which gates the aggregation job, and the receipt artifact
keeps its name. The hub copy matches `runtime-probe.yml` line for line in the verify loop, and the
workflow tests compare the two.
The two other probes stay separate because folding them into their hubs would make every hub wait
for the macOS and Windows runtimes.

The aggregation job downloads both artifact sets, verifies the complete
target inventory and both receipts for each pair, and checks the executable
headers before staging the runtimes beside their hubs. It restores Unix executable
modes to `0755` after artifact transport and writes one common standalone
README. The existing npm pack, archive, manifest, bundle and attestation steps
then consume `.mango/out/<platform>/`; archive names and the two-binary layout
stay the same. Rust toolchains remain:

| Platforms                            | Runner           | Rust target / toolchain                                             |
| ------------------------------------ | ---------------- | ------------------------------------------------------------------- |
| `linux-x64`, `linux-arm64`           | `ubuntu-latest`  | `<arch>-unknown-linux-gnu.2.17` via cargo-zigbuild (glibc floor)    |
| `linux-x64-musl`, `linux-arm64-musl` | `ubuntu-latest`  | `<arch>-unknown-linux-musl` via cargo-zigbuild (static)             |
| `darwin-x64`, `darwin-arm64`         | `macos-latest`   | `x86_64-apple-darwin` / `aarch64-apple-darwin`, Xcode               |
| `windows-x64`, `windows-arm64`       | `windows-latest` | `x86_64-pc-windows-msvc` / `aarch64-pc-windows-msvc`, MSVC (+ LLVM) |

- **glibc floor: 2.17.** The Bun-compiled hub already requires `GLIBC_2.17` (its
  highest versioned symbol on both architectures), so linking the runtime at the
  same floor adds no requirement to the pair. `GLIBC_FLOOR` in
  `scripts/lib/runtime-build.ts` is the one place that names it; cargo-zigbuild
  applies it through the `.2.17` target suffix.
- **C and assembly dependencies.** `aws-lc-sys` (TLS, C + assembly),
  `ring` (hashing and random bytes in the `mango-agent` crates, C + assembly) and
  `rquickjs-sys` (QuickJS, C) are compiled per target. zig is their C toolchain on Linux. `windows-arm64` is cross-compiled on
  the x64 Windows image, which carries the ARM64 MSVC libraries and the clang
  that `ring` and `aws-lc-sys` need for aarch64 Windows; a native `windows-11-arm` runner is the
  fallback if that image ever drops them.
- **Static CRT on Windows.** `.cargo/config.toml` links the MSVC C runtime
  statically (`+crt-static`). A dynamic CRT imports `VCRUNTIME140.dll`, which
  comes from the Visual C++ Redistributable rather than Windows, so the runtime
  would fail to start on a machine without it (CI images have it, which hides
  the gap). The Bun hub has no such import either. A `RUSTFLAGS` override
  replaces that setting, so the staging check also rejects any Windows runtime
  importing `VCRUNTIME*`/`MSVCP*` DLLs.
- **Reproducible link on Windows.** The same table passes `/Brepro` to
  `link.exe`, which derives the PE timestamp and the debug-directory stamps from
  the image instead of the clock. Without it two builds of the same inputs
  differed in 24 bytes.
- **Release profile.** The workspace `[profile.release]` builds the runtime with
  `opt-level = 3`, fat LTO, one codegen unit, and `strip = true`; see
  [runtime-metrics.md](runtime-metrics.md) for the size and build-time
  trade-off. It keeps `panic = "unwind"` on purpose: handler panic isolation
  catches unwinds, so the crate refuses to compile under `panic = "abort"`.
  Pull-request runtime artifacts override only LTO and codegen units to
  `lto=off` and 16 units, including PRs that touch Rust. Main, tag releases, Canary,
  scheduled distribution checks, and scheduled/manual release dry runs keep
  fat LTO and one unit. The reusable artifact builder rejects `light` on every
  event except `pull_request`, before checkout or cache access.
  Main is the first shipping-profile build of a PR change. A shipping-profile
  runtime or smoke failure on main blocks Canary through CI's mandatory Gate;
  those bytes cannot publish. A defect unique to fat LTO can therefore turn
  main red after a green PR. Light caches come only from CI's cache-only main
  seed, which builds the light profile after the Gate and uploads nothing; see
  `docs/reference/testing.md`.
- **Toolchain pins.** Rust comes from `rust-toolchain.toml`; zig is downloaded
  at a pinned version and SHA-256 (`ZIG_VERSION`/`ZIG_SHA256` in
  `runtime-build.yml`); cargo-zigbuild is installed at a pinned version by
  `taiki-e/install-action`, which verifies its own checksum.
- **Version.** The release version is not a compile input: cargo builds the
  same bytes for any version, and `scripts/lib/runtime-stamp.ts` writes it into
  a fixed slot of the staged copy after the link (canary and dry-run versions
  differ from the committed manifest). The patcher requires exactly one copy of
  the slot's magic and a slot that is unstamped or already carries the version.
  It patches ELF in place, requires a PE optional-header `CheckSum` of 0, and
  re-signs a Mach-O ad hoc under the identifier the linker chose, so a macOS
  host without `codesign` fails the build. A binary prints the version bare
  from `--version`, the line the hub's doctor and WSL/SSH provisioning compare
  verbatim, and the post-build `--version` check is what catches an optimizer
  that folded the slot. An unstamped binary (`cargo build`, `cargo test`)
  reports the manifest version.
- **Input digest.** On a push to main, each shipping runtime job hashes
  everything that determines the unstamped binary
  (`scripts/lib/runtime-input-digest.ts`): the tracked files of the five crates
  the runtime links (not their `tests/`, `examples/` or `benches/`),
  `Cargo.toml`, `Cargo.lock`, `rust-toolchain.toml`, `.cargo/config.toml`, the
  root `.gitattributes` (its eol rules decide the bytes a Windows runner
  checks out), the generated runtime-contract JSON and `login.json` the crates embed, the
  setup-zigbuild action, the cargo command, the profile, the build-related
  environment, and the `rustc`, zig and cargo-zigbuild versions the job
  observes. It uploads cargo's own output, which stamping never touches, as
  `runtime-unstamped-<platform>-<digest>` with a `receipt.json` (seven days),
  and prints the digest beside the binary's SHA-256 in the step summary, so a
  maintainer can check that two runs with one digest built one binary. A
  failure in these steps only warns. The runner
  image, Xcode, MSVC and C compiler versions are in the receipt but not in the
  digest: they change about weekly and the job cannot pin them. Artifact names
  are forgeable: anyone can compute the digest, and a pull request run, a fork's
  included, stores artifacts in this repository under its own workflow file, so
  the main-only `if` and the receipt's self-reported producer prove nothing. A
  consumer must find the artifact by listing runs of this workflow's caller
  with event push, branch main and a head repository equal to the base
  repository, and verify that run through the Actions API, never by artifact
  name alone.
  `runtime-input-digest-policy.unit.test.ts` fails when a crate starts reading a
  file or variable the digest does not cover. Locally, `bun
./scripts/ci/runtime-input-digest.ts digest --platform linux-x64-musl
--profile shipping` prints it (`--manifest` shows the inputs, `--allow-dirty`
  hashes uncommitted ones).
- **Reusing an unstamped runtime.** A push to main can skip cargo and stamp an
  earlier run's unstamped binary instead. It is off until a maintainer runs
  `gh variable set RUNTIME_REUSE --body true` (`gh variable delete RUNTIME_REUSE`
  turns it off), and it applies only to the shipping profile of a push to main
  (never a pull request, the light profile, a dispatch or a release, which
  always compile). After the digest step, `scripts/ci/runtime-base-reuse.ts`
  lists the recent CI runs of this repository (at most 100 runs, 5 candidates,
  60 s) and accepts a candidate only when all of these hold: a `ci.yml` push to
  main from this repository, read as its first attempt (`attempts/1`, so a
  later re-run of the producer changes nothing); its `Runtime <platform>` build
  job in that attempt succeeded (the run itself may have been cancelled later,
  which is why the job decides, not the run); its commit is an ancestor of this
  one; exactly one unexpired artifact carries this digest and was created
  while that job ran. The download checks the ZIP's SHA-256 against the digest
  the API recorded at upload; the verification then requires the `receipt.json`
  to parse strictly and its binary SHA-256 to equal the extracted binary's. The
  binary must be unstamped and its header correct. Every refusal and every
  error before that point falls back to cargo with a warning. Once a base is
  verified the same `build-runtime.ts` stages, stamps and verifies it
  (`--prebuilt-unstamped`), and a failure there fails the job rather than
  silently compiling; the next push would pick the same base again, so the
  job's error annotation says to run `gh variable set RUNTIME_REUSE --body
false` (or delete the variable) and push again to compile from source. Reuse
  also needs an exact `rust-cache` hit, because the
  post step would otherwise save an empty `target/` under the key. The reused
  base is not uploaded again: its seven days keep counting from the run that
  compiled it, and a 30-day `runtime-reuse-<platform>-<run>-<digest>-<sha256>`
  record, plus the step summary, say which run produced the bytes. Job names,
  outputs and downstream artifacts are unchanged. Canary reads the marker step
  `Use reused runtime base` and that record, and refuses a source whose record
  or producer fails the same rules (see `canary-validation.md`). To force a
  rebuild, set the variable to anything but `true` (or delete it), or change
  any digest input, which gives the build a digest no earlier run has.
  `runtime-base-reuse-policy.unit.test.ts` pins the gate, the fallback, the `actions: read` grant and that stable
  releases build from source.
- **Checks.** `scripts/build-runtime.ts` and the `--runtime-dir` staging both
  read each binary's header (`scripts/lib/executable-header.ts`): ELF, Mach-O,
  or PE; x64 or arm64; the glibc loader for gnu, no interpreter for musl; no
  `GLIBC_` symbol above the floor; and no Visual C++ Redistributable DLL in a PE's
  import or delay-import table. A runtime this machine can execute must also
  answer `--version` with the release version.

Locally, `bun run build --binary --platform <host>` runs
`cargo build --release --locked -p mangostudio-runtime --target <triple>` for the
host's own target (linked against the host's glibc, so not a distribution
artifact). Native compilation supports only the matching host platform/libc.
For a foreign target, explicitly select `--compiler bytecode` and supply a
prebuilt runtime. Bytecode mode supports all 8 targets and selects all of them
when `--platform` is omitted. `--runtime-dir <dir>` (or `RUNTIME_DIR`) must hold
`<dir>/<platform-id>/mangostudio-runtime[.exe]`, for example from
`bun run build:runtime --platform linux-arm64 --zig --out <dir>` with zig and
cargo-zigbuild on `PATH`. A missing file is an error naming it; the build never
substitutes another runtime.

### What each channel publishes

A stable release publishes everything, and so does a pre-release tag — the
difference there is which pointers move, not which assets are built (see
[Pre-release tags](#pre-release-tags)). Canary does not: it cuts a release from
the latest green `main` commit once a day.

| Channel             | Platform archives | Raw runtimes    | Raw hubs                                   |
| ------------------- | ----------------- | --------------- | ------------------------------------------ |
| Stable release      | all 8 platforms   | all 8 platforms | all 8 platforms                            |
| Canary (per commit) | all 8 platforms   | all 8 platforms | `linux-x64`, `darwin-arm64`, `windows-x64` |

Archives stay at the full matrix on both channels because the Cargo launcher
resolves an archive for whatever host it was built for, so narrowing them would
strand canary launchers. Raw runtimes stay at the full matrix too: a canary hub
starts them in containers, on machines that dial in and in live updates, whatever
its own platform is. Raw hubs are curated, because the other five would add about
400 MB per release and an archive holds the same binary.

The canary set is chosen **by name** in `selectCanaryAssets`
(`scripts/lib/release-assets.ts`) and staged by
`scripts/release/stage-canary-assets.ts`, not by a shell glob. Adding a new asset
type to the release plan therefore cannot widen a canary upload on its own; a
unit test pins that. Widening the curated platform list is a one-line change to
`CANARY_PAIR_PLATFORMS`.

Narrowing it leaves nothing behind: each canary release carries only what that
run staged, so the raw hub of a platform dropped from `CANARY_PAIR_PLATFORMS`
simply stops appearing in the next release.

### Per-commit identity and `canary-manifest.json`

Canary cuts **one release per selected commit**, tagged `v<version>` with the
sha-stamped version the binaries report — `v0.1.0-canary.abc1234`, carrying
`mangostudio-runtime-0.1.0-canary.abc1234-linux-x64`. Tag, file names and
reported version all agree.

It is not the rolling `v<root>-canary` pre-release it used to be, and cannot go
back to being one: this repository has **immutable releases** enabled, so a
published release's assets can never be replaced and a tag that carried one can
never be reused. The rolling release published before 2026-09-16 is frozen in
place; nothing republishes it, and hubs installed from it keep resolving it.

Two consequences worth knowing:

- **Nothing reconstructs a canary tag from a version.** `install.sh --canary`,
  `install.ps1 -Canary` and the hub's own update check all resolve the newest
  canary pre-release from the release list. That lookup is an anonymous
  `api.github.com` call by default, so it shares the caller's 60-requests-per-hour
  limit. Set `GITHUB_TOKEN` (or `GH_TOKEN` when it is unset) and both installers
  send it as `Authorization: Bearer <token>` on that call and nothing else:
  release asset downloads from `github.com` never carry it. `install.sh` hands the
  header to curl through a config on stdin, so it never shows up in `ps`. An
  empty value counts as unset. The hub reads the same variables for its own
  `api.github.com` calls (the stable update check, and the canary release list
  behind the update check and `mangostudio upgrade --canary`) and scopes the
  header to that host: it is dropped on a redirect elsewhere and never sent to
  `github.com` downloads. `mangostudio upgrade` hands the embedded script a
  downloaded archive, so the script makes no API call and does not receive
  either variable. A hub started with `serve -d` only sees them when they
  survive its detached environment, which they do not today.
- **Old canary releases are pruned**, tag included, to a keep-window
  (`scripts/release/prune-canary-releases.ts`, 14 by default, roughly fourteen
  days when main advances daily, and ~15 GB of release storage at ~1.1 GB per
  release). A hub older than the window can no longer download its own runtime
  pair and has to upgrade first; it is told exactly that.

  The window counts published releases only, so an interrupted upload never
  evicts a build hubs can still use — and the leftover draft it left behind is
  deleted outright, since a superseded run never returns to finish it and a
  per-commit tag is never retried.

  Deleting the tag is possible only because the `release tags` ruleset excludes
  `refs/tags/v*-canary.*`. Every other `v*` tag stays undeletable and unmovable,
  the frozen `v<root>-canary` one included — it carries no dot. The tag's _name_
  is reserved forever once an immutable release has used it either way, so
  pruning frees the ref, never the name.

`canary-manifest.json` ships beside the assets, is listed in `SHA256SUMS` like
everything else, and records the source commit, the build time, and the digest
of both halves of every published pair. It is what names the _commit_ behind a
version: an install records it in the target's `runtime.json` next to the
digest, and `runtime health` prints it. A release that publishes no manifest is
tolerated, and so is one whose `schemaVersion` this hub does not know, which
reads as no manifest rather than as a record it would be guessing at.

The manifest's other job is now historical: the hub cross-checks it before
installing from the **frozen rolling tag**, where the asset behind a name is
whatever the last run put there. A per-commit release cannot move, so that check
does not run for one.

Current release automation copies installer scripts into `release-assets/` and lists
them in `SHA256SUMS` alongside the archives. This is a workflow contract, not proof
that an older release contains them: on 2026-10-22, latest stable `v0.1.1` has no
`install.sh` or `install.ps1`, so its `releases/latest/download/install.*` URLs fail.
Use the verified package channel or manual archives in the README until a release
actually publishes a compatible script/archive pairing. Website mirrors need that
functional qualification too; HTTP success alone is insufficient.

The hub binary also embeds the same bytes
(`apps/api/src/modules/updates/infrastructure/embedded-installers.ts`) and runs
them locally for an upgrade, `--use`, `--prune`, and `--uninstall`.

`MANGOSTUDIO_INSTALL_DIR` may name a directory other programs use, so `--uninstall`
removes entries by name instead of the whole root: version directories that contain
the hub binary, `current`, `install-origin.json`, and the lock and scratch entries of
the scripts, the hub and the Cargo launcher. The root goes only when nothing else is
left in it, and a root without an install is not touched. `install.ps1` also keeps the
user PATH entry of a bin directory that still has other files in it. A new kind of
entry in the root has to be added to `do_uninstall` and `Invoke-Uninstall`.
`--prune`, which an upgrade also runs at its end, follows the same rule for version
directories. A failed prune or uninstall can leave one
without its hub binary, so both actions also remove the directories the record lists
under `prunePending`.

### How the binary upgrades itself

`mangostudio upgrade` never reimplements the install layout and never downloads
executable code. It resolves a target, downloads and verifies an archive, then
runs the install script embedded in its own binary against that archive:

| Channel          | Source                                                                        | Verified against                         |
| ---------------- | ----------------------------------------------------------------------------- | ---------------------------------------- |
| stable           | `mangostudio-<v>-<platform>.tar.gz\|.zip` from tag `v<v>`                     | that tag's `SHA256SUMS` (SHA-256)        |
| canary, latest   | the newest canary release's archive; `canary-manifest.json` names the commit  | that release's `SHA256SUMS`              |
| canary, `<sha7>` | the `@mangostudio/cli-<os>-<cpu>` npm tarball whose version ends in `.<sha7>` | the registry's `dist.integrity` (sha512) |

The platform id is baked into the binary at build time
(`BUILD_PLATFORM_ID`, `scripts/build.ts`), so a musl build never fetches a glibc
archive. musl has no npm package, so `upgrade --canary <sha7>` cannot resolve a
tarball there; plain `upgrade --canary` still works. Package-manager installs are not
upgraded in place: `upgrade` prints (or, with `--yes`, runs) the manager's own
command. `docs/reference/cli.md` has the per-origin table and exit codes.

The embedded scripts are the same bytes the release ships: the dry run diffs
`mangostudio __installer sh` against `scripts/install/install.sh` so the two
cannot drift.

## Version source

There is **one** release version. The root `package.json` `version` is canonical;
the `VERSION` environment variable (set by the release workflow from the pushed
tag) overrides it. `scripts/lib/release-version.ts` resolves it for the binary
build, the npm packaging step, and the changelog, validating semver so a typo
fails before any artifact is produced — no silent `0.0.0` / `0.0.1` fallbacks.

The root and every shipped workspace must carry the same version and release in
lockstep:

- `package.json`
- `apps/api/package.json`, `apps/frontend/package.json`, `apps/shared/package.json`
- `packages/cli/package.json`
- `crates/mangostudio-launcher/Cargo.toml` and the launcher's `mangostudio`
  entry in the root `Cargo.lock` (the release publishes with `--locked`, so
  both must move together without changing the protocol version)
- `crates/mangostudio-runtime/Cargo.toml` and its `Cargo.lock` entry (the
  fallback version a plain `cargo build` of the runtime reports)

`bun run check:versions` enforces this; it also runs as part of `bun run check`.
Pass `--expect <version>` to additionally require the committed version to match
a tag **and** `CHANGELOG.md` to carry the `<version>` release section (the
release workflow runs `bun run check:versions --expect <tag>` before building
any artifact). `bun run release:prepare <version>` stages all of the above in
one command.

## Changelog

The changelog is generated at release preparation — `bun run release:prepare`
regenerates `CHANGELOG.md` alongside the version bump, so the section for a
release lands on `main` **before** its tag is pushed. The release workflow only
gates on it being there; no job writes the changelog back after the fact.

`bun run changelog` wraps git-cliff (config: `cliff.toml`):

| Command                                             | Effect                                                                  |
| --------------------------------------------------- | ----------------------------------------------------------------------- |
| `bun run changelog --init [version]`                | Regenerate `CHANGELOG.md` from full history (default tag: root version) |
| `bun run changelog --preview [--base r] [--head r]` | Print this branch's entries (powers the PR preview bot)                 |
| `bun run changelog --release <version>`             | Regenerate `CHANGELOG.md` including `<version>`                         |

Historical separator repair uses a separate, bounded command:

```sh
bun run changelog:separators
bun run changelog:separators --check
```

It inserts only a missing blank line between a final bullet and the next dated release
heading in the root and protocol changelogs. It checks that both are regular UTF-8 files
at their repository paths, then replaces each repaired file atomically. Historical entries,
dates, versions, line endings and tag attribution are preserved.
`--check` reports missing separators without writing. Running the repair again leaves both
files identical. Use the normal release commands to generate new sections, including the
protocol's prepend-only release sections.

Every PR gets a changelog preview in a managed bot comment, published by
`.github/workflows/pr-qa-report.yml` together with the commit summary; the QA
metrics comparison is a second, separate comment. The commit list and the
changelog entries each fold once they exceed five items.

### Pull request titles

A squash merge takes its subject from the PR title, and `cliff.toml` sets
`filter_unconventional = true` and groups commits only by the types its
`commit_parsers` name. A title with any other type reaches `main` and drops out of
`CHANGELOG.md` and the release notes without a warning.

The `PR title` workflow (`.github/workflows/pr-title.yml`, job `Title has a changelog type`)
runs `scripts/ci/check-pr-title.ts` on every PR to `main` and fails a title that is not
`type(scope): summary` or `type: summary`, with an optional `!` before the colon, a type from
the list below, a summary, and no leading or trailing space. The failure names the title it
received and the expected shape. The types are read from `cliff.toml` when the check runs, so
the two cannot drift: a parser that groups a whole type (`^feat`) adds it, while a skip parser
(`^chore\(release\)`) and a scope-narrowed one (`^build\(deps\)`) add nothing.

Allowed types: `feat`, `fix`, `perf`, `refactor`, `security`, `migration`, `docs`, `test`, `ci`,
`build`, `style`, `chore`, `revert`.

The workflow checks out the base branch, not the PR head, so a PR cannot loosen the check or add a
type to `cliff.toml` and pass itself. A new type is usable in a title once its change is on `main`.
Two repository settings sit outside the workflow and decide whether it guards anything:

- The main ruleset has to require the `Title has a changelog type` context by name. The workflow
  is not part of any aggregate gate, so a red check that is not required still merges.
- The squash-title setting has to be `PR_TITLE`. Under `COMMIT_OR_PR_TITLE`, GitHub squashes a
  single-commit PR under that commit's own subject and the title is not what lands.

## Testing the release pipeline

CI calls `.github/workflows/release-dry-run.yml` on every PR, but a cheap
`changes` job runs the actual dry-run lanes only for PRs that touch release
workflows, release scripts, install scripts, binary build tooling, CLI packages,
or Dockerfiles. Its `gate-unique` job reports the PR API context
`Release Dry Run / Release Dry Run Gate`, and `CI Gate` includes the reusable
workflow result. The main ruleset requires both contexts (see
[`ci.md`](./ci.md#branch-protection--required-checks)). It also runs weekly as a
drift check and can be started manually with `workflow_dispatch`. (This is
read-only and unrelated to the [Canary channel](#canary-channel), which actually
publishes from `main`.)

The dry-run is read-only: it verifies lockstep versions, builds one Linux binary
with a synthetic prerelease version, assembles and validates the matching npm
distribution, runs the npm publisher in `--dry-run` mode, archives the binary,
verifies `SHA256SUMS`, installs the local tarball through `install.sh --local`,
and exercises `--use` / `--prune` / `--uninstall` and the install layout
(`current`, the bin link) against that install. It also diffs the hub binary's
embedded installer scripts against the committed ones, then builds and archives
a windows-x64 binary and hands it to a second job that runs the same
`install.ps1 --local` / `-Use` / `-Prune` / `-Uninstall` sequence on a real
Windows PowerShell 5.1 runner. Finally it renders Homebrew and Scoop manifests
into the runner temp directory. PRs that touch `crates/mangostudio-launcher/**` also run
`cargo publish --dry-run --locked`; scheduled and manual dry-run runs include
that cargo check as well.

Only a real signed tag exercises registry and repository side effects: npm
publication, GHCR push, GitHub Release upload, Homebrew tap push, Scoop bucket
push, crates.io publication, and the cross-platform `verify-release` matrix.
Those steps stay in `.github/workflows/release.yml`.

## Canary channel

`.github/workflows/canary.yml` runs daily at 06:17 UTC and supports manual
`workflow_dispatch` on `main`. Its `source` job selects the latest successful
`ci.yml` push run on `main`, validates its commit SHA, and resolves the canary
version from that commit. "Latest" means the greatest original CI run number,
not the latest rerun completion time: rerunning an older push cannot supersede
a newer successful push. The selector checks the active workflow ID and path,
repository and head repository, event, branch, completed/successful verdict,
full SHA and run URL. It freezes the run ID, successful attempt, run number,
workflow identity and source SHA as job outputs before resolving the version.
A missing or inconsistent result fails without substituting the scheduler's
SHA or the current main tip. Selection code executes from the workflow revision;
version resolution executes from the selected application source.

The selector lists only runs created in the last 30 days
(`CANARY_SOURCE_WINDOW_DAYS`, the push value of `publication_retention_days` in
`ci.yml`). An older run's distribution bundles have expired, so it cannot be
promoted anyway, and listing every successful push grew with each merge until the
API's 1000-result cap. The window is a `created=>=` bound on the run listing, and
the winner's `created_at` is checked against it as well. When nothing in the window
qualifies, the error names it: `expected a completed successful main push CI run
created since <ISO date> | received: none`. Runs named explicitly, by
`recover_source_run_id` or by a restored `source.json` snapshot, are read
individually and keep no window.

The `approve` job promotes the existing shipping distribution from that CI
run; Canary never compiles it again. It qualifies the CI Gate, shipping builder,
six native binary smoke jobs, container smoke, same-source CodeQL analyses (the
Rust ones may instead be covered by an earlier main analysis) and relevant Cargo
Shim/Protocol workflows (a path-filtered skip counts only when an earlier main
run of the workflow covers the commit). The main runtime cache seed remains
mandatory through the successful whole-CI verdict. See
[the qualification policy](canary-validation.md) for exact job identities.

Approval binds immutable artifact IDs and ZIP digests to a successful producer
attempt, verifies builder provenance and fixes the original manifest and build
time. Light-profile and PR artifacts cannot be promoted. Missing, expired,
ambiguous or conflicting evidence fails without a rebuild fallback.

A full workflow rerun restores its original `source.json` snapshot. A failed-job
rerun reuses successful dependency outputs, so each publisher independently
rechecks external bytes and current channel owners before its first write.
The source snapshot and approval archive retain for 30 days. Main CI retains
only its three publication bundles for 30 days; transient inputs and target
smoke bundles keep seven days. The window starts when each artifact is produced,
not when a later recovery is requested.

If a full rerun's original source snapshot is unavailable, the ordinary rerun
fails closed. To recover an already approved version, dispatch the current
`canary.yml` on `main` with all three optional inputs together.

- `recover_source_run_id` is the original source **CI** run ID.
- `recover_source_attempt` is its exact completed, successful push attempt.
- `recover_approval_sha256` is the lowercase SHA256 of the original authenticated
  approval payload (`promotion-approval.tar.gz`), including its original bytes.

Obtain these values from the retained approval receipt and authenticated payload.
The source selector reads only that exact CI attempt and applies the usual
repository, active CI workflow, push/main, success, SHA and URL checks. Version
resolution still reads the selected application commit. Approval must recover
signed release evidence or an authenticated Actions approval with the supplied
payload hash. Missing or different approval bytes fail before fresh CI acquisition.
Qualification and both channel audits still run. A complete existing version is a
verified no-op; an incomplete version follows the usual partial-publication rules.
The recovery inputs persist on full reruns, so recovery remains pinned even when
that execution's source snapshot is unavailable. The original execution continues
to use its original workflow revision.

Publisher code executes at the trusted workflow execution revision, while
application bytes come from the selected CI artifacts. The receipt records both
identities and the supported schema; qualification requires compatible producer
workflow definitions. A checkout does not change OIDC/provenance source claims.
The builder attestation proves application origin; publisher attestations prove
the execution that approved or published those bytes.
The jobs that audit both channels use scoped `contents: write` capability so
unfinished release drafts are visible; their audit commands only read. The
GitHub publisher owns release mutations, and checkout credentials are not persisted.

Both channels use the same version, `<root-version>-canary.<sha7>` (e.g.
`0.1.0-canary.1234abc`), where `<sha7>` is the 7-char short commit SHA: npm
publishes it under the `canary` dist-tag, and GitHub Releases cuts a
`v<root-version>-canary.<sha7>` pre-release carrying assets of the same name.
Consume canary builds with npm or the GitHub pre-release archives:

```bash
# npm — the `canary` dist-tag; `latest` is never touched
npm install -g mangostudio@canary

# GitHub Releases — the newest canary pre-release's archives and SHA256SUMS
gh release download --repo juliopolycarpo/mangostudio \
  "$(gh release list --repo juliopolycarpo/mangostudio --json tagName,isPrerelease \
    --jq 'map(select(.isPrerelease and (.tagName | test("-canary")))) | .[0].tagName // empty')"

# An installed hub — newest canary, or one commit
mangostudio upgrade --canary
mangostudio upgrade --canary 1234abc
```

| Channel         | Job                     | What it publishes                                                                                                           |
| --------------- | ----------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| GitHub Releases | `github-release-canary` | A `v<version>` pre-release per green main commit, with its assets and `SHA256SUMS`. Older ones are pruned to a keep-window. |
| npm             | `npm-canary`            | `mangostudio@<version>` under the `canary` dist-tag, so `npm i -g mangostudio` (latest) never resolves to a canary.         |

Post-write GitHub audits share up to 60 seconds of retry delays for delayed
visibility. A newly created draft, uploaded asset or completed publication must
be confirmed before another mutation. Initial absence audits remain immediate.
Identity, integrity, authorization and other HTTP failures still stop publication.
Exhausted visibility waits fail and retain the original-byte recovery procedure.

Npm verification and tag promotion have one forty-minute monotonic wall-clock TTL,
sized for npm serving a just-published version up to thirteen minutes late, the longest observed,
including HTTP reads, body downloads, source-ordering checks and tag commands.
Post-publication reads retry HTTP 404, 408, 429 and 5xx with backoff from one second
to one minute, sharing the deadline across all seven packages and final tag
confirmations. The delays total thirty-five minutes, so a version that never
appears ends as a missing-package failure inside the TTL. Valid stale or absent canary tags are polled after successful writes;
mutations are never retried by this polling loop. Logs identify the package or URL,
attempt, HTTP status, elapsed/remaining time and next delay, then report a settled
read or exhaustion. Expiry aborts outstanding reads/commands and fails with recovery
instructions; it never counts an unverified publication as successful.
Successful archives are downloaded and verified once, and all seven packages must
pass the full audit before tag writes. The initial absence audit stays immediate.
Authorization errors, malformed metadata, transport errors and invalid identity,
integrity or provenance still fail without a retry. Recover using the original
approved bytes if external effects already exist.

The channels publish independently after approval. Before a no-op, both channels
must pass integrity verification: all six platform npm packages and the wrapper
are downloaded and checked against the approved manifest, and the GitHub release
must have the exact source tag and complete immutable asset set. Registry/API
errors are failures; only a real 404 proves absence.

Recovery publishes missing platform versions before the wrapper, then verifies
all seven packages and repairs only their `canary` dist-tags. A matching GitHub
draft receives only missing assets and becomes public after its complete asset
set verifies. Existing conflicting versions/assets/tags fail without overwrite
or deletion. `latest` is unchanged. Every npm Trusted Publisher must allow
`canary.yml`, environment `canary`, and **Allow npm dist-tag** for tag repair.

The `canary-publish` group serializes manual and scheduled executions with
`cancel-in-progress: false`. Fresh guards refuse older or divergent source writes.
A complete older version can be a verified superseded no-op when all seven
channel tags consistently point to a newer descendant. Failure or cancellation
can leave partial external publication; the summary records job outcomes and
frozen evidence without claiming rollback. Use **Re-run failed jobs** to resume
its original approval.

Each successful approval job reserves its version with an attested immutable
archive, including verified no-ops and recovered executions. Published releases
also retain `promotion.json`, the original builder checksums bundle and original
approval archive, all bound by the publisher-attested `SHA256SUMS`. This allows
complete-version verification after Actions artifacts expire. Partial publication
still needs its original missing payloads: if those are expired or manually
deleted, fail and publish a new source version. A deleted reservation is never
silently replaced with a later build. The search for a reservation covers the canary
runs created since 35 days before the commit's first CI run: GitHub allows a re-run for
30 days, and a re-run can select a commit newer than itself. Superseded releases removed by the existing
keep-window are not recreated by stale retries. Frozen `v<root>-canary` rolling aliases
are excluded from per-SHA channel ordering; source-stamped history still requires
immutable releases and proven source ancestry.

### Distribution bundle compression

Distribution bundles are `upload-artifact` payloads consumed by CI smoke jobs
and, for main shipping publication scopes, by a later Canary run. Published
application files do not depend on how they are compressed — `SHA256SUMS` is computed over the release archives, not
over bundles — so the only question is what buys the most wall clock.

The answer is not uniform, because the payloads are not alike. Measured against
a real `linux-x64` asset set (`bun scripts/test-build.ts`):

| Bundle                        | `tar -czf` (gzip 6) |                 gzip 1 |                stored |
| ----------------------------- | ------------------: | ---------------------: | --------------------: |
| target (manifest + 1 archive) |   3.06 s → 79.41 MB |      2.68 s → 79.51 MB | **0.15 s → 82.78 MB** |
| `assets` (one target's worth) | 12.87 s → 159.17 MB | **6.62 s → 165.24 MB** |    0.45 s → 259.41 MB |

A **target** bundle is the manifest, `SHA256SUMS`, and one platform archive that
is already `.tar.gz` (or `.zip`). Gzip has nothing to find in the member holding
99% of the bytes, so it is stored — 20× faster for 4% more bytes. A **scoped**
bundle (`assets`, `npm`, `checksums`) carries uncompressed hub and runtime
binaries, npm platform packages, or plain text, so gzip does real work, but not
at level 6: level 1 nearly halves the CPU for 3.8% more bytes.

Those bytes are cheap. The `assets` artifact measured 1173.8 MB uploaded in 10 s
(~117 MB/s) on a real run, so trading size for CPU wins at this ratio.

Measured on the lane itself, `main` @ `dffc218e` against the change:

|                                                           |    before |     run 1 |    run 2 |
| --------------------------------------------------------- | --------: | --------: | -------: |
| `Create content-addressed bundles`                        |      83 s |      40 s | **39 s** |
| upload steps, summed                                      |      44 s |      83 s |     46 s |
| `Distribution / Build immutable distribution` (whole job) |     197 s |     185 s |    149 s |
| `assets` artifact                                         | 1173.8 MB | 1218.2 MB |        — |
| `npm` artifact                                            |  439.9 MB |  473.6 MB |        — |
| one target artifact (`linux-x64`)                         |   78.6 MB |   78.8 MB |        — |

Bundling halves, and uploads are unchanged — the extra bytes cost about 2 s.

**Two runs, because one would have lied.** On run 1 the summed upload steps looked
like a 39 s regression that would have cancelled the win. It was runner noise: two
target uploads took 15 s and 19 s where the other six took 3 s, for payloads that
differ from each other by less than a megabyte. Run 2 put every target back at
2–3 s. Upload timings at this size need several runs before one is attributed to
a change; the bundling step, at 83 s twice and ~39 s twice, does not.

The target bundles grow **0.3%**, not the 4% a local run suggests. Local numbers
overstate it because a development tree's `distribution-manifest.json` carries a
`files` listing of whatever is lying around — 18,425 entries and 3.3 MB in one
local case, against ~0.25 MB in CI — and that manifest, not the archive, is
where target-bundle gzip found its bytes. The time saving is unaffected: it comes
from not re-gzipping the 79 MB archive member.

Two consequences worth keeping straight:

- **The name states the compression.** Target bundles are `<target>.tar`, scoped
  bundles are `<scope>.tar.gz`. The attestation `subject-path` and the
  `download-distribution` glob each name both shapes; `*.tar` does not match
  `*.tar.gz`, so neither is counted twice.
- **Every upload stays at `compression-level: 0`.** `bundle-distribution.ts`
  already made the one compression decision. Letting the artifact zip Deflate on
  top costs a full single-threaded pass, and on a stored target bundle it would
  simply relocate the gzip that storing it removed.

Bundles are written and extracted by `Bun.Archive` (see
[`tooling.md`](./tooling.md)), which keeps the executable bit through both bundle
shapes; `scripts/tests/distribution-extraction.unit.test.ts` pins that. The
timings above were taken with GNU tar and `gzip`; `Bun.Archive` creates the same
levels faster.

### Distribution artifact trust

`distribution-build.yml` attests bundles on every build except pull requests
(attestation needs `id-token: write`, which fork PRs cannot use, and PR builds
would pollute the attestation log). PR CI still downloads those bundles for
binary smoke tests, but only within the run that produced them — checksum
verification against `distribution-manifest.json` detects corruption, not
substitution, because the manifest ships inside the same artifact.

Release and canary publish jobs opt into `verify-attestation` on
`download-distribution`, which runs `gh attestation verify` on the bundle
**before** extraction. That makes build provenance load-bearing on every path
that publishes to npm, GitHub Releases, or GHCR. Manifest checksum
validation still runs after extract. The `homebrew` and `scoop` jobs take
`SHA256SUMS` from the published release instead and run `gh attestation verify` on it.

The manifest also records the `runtimeProfile` the bundle's runtimes were built
with (`shipping` or `light`). A light bundle has the same names, layout and
manifest shape as a shipping one, so nothing else tells them apart. Release and
canary pass `runtime-profile: shipping` to `download-distribution`, which makes
`distribution-manifest.ts --validate` fail with
`expected runtime profile: shipping | received: light` before anything is
published; PR smoke consumers pass nothing and accept whichever profile the
bundle records. `distribution-build.yml` passes its `runtime_profile` input to
both the runtime builder and the manifest step's `RUNTIME_PROFILE`, so PR bundles
record `light` and release bundles record `shipping`.

Manifest schema version 5 records per-target `compiler` provenance (`mode`,
`version`, `revision`, executable `sha256`) alongside `bunRuntime` provenance.
The global `bunVersion` and `bunRevision` describe the packaging host; each
target's compiler record identifies the Bun that compiled that hub. Bundles from an older schema
are rejected, because manifests never outlive the run that wrote them.

The public assets carry provenance too: `github-release` (stable) and
`github-release-canary` attest `SHA256SUMS`, `install.sh` and `install.ps1`
with `actions/attest-build-provenance` right before uploading them. `SHA256SUMS`
names every archive and raw binary, so one record covers the asset set
transitively. Anyone can check a download with
`gh attestation verify SHA256SUMS --repo juliopolycarpo/mangostudio`; the hub's
own `upgrade` verifies checksums today and does not yet verify the attestation.

Caveats:

- `ghcr.io/juliopolycarpo/mangostudio:canary` and
  `ghcr.io/juliopolycarpo/mangostudio:canary-<sha7>` are no longer updated.
  Existing GHCR canary tags remain in the registry until manually cleaned up.
  Docker users who need between-tag builds should switch to the npm canary
  (`npm install -g mangostudio@canary`) or download the GitHub pre-release
  archives. Tagged releases still publish the full Docker image set.
- The workflow no longer publishes crates.io canaries. See the
  [historical Cargo canary receipt](#historical-cargo-canary-receipt); it does not
  establish current latest-canary resolution.
- Canary-like `v<version>-canary.<sha7>` tags remain excluded from the tag release
  trigger (`!v*-canary*`) as a guard for legacy or manual per-SHA tags.

## Nightly distribution health

`.github/workflows/nightly-distribution-health.yml` runs daily at 06:00 UTC (plus
`workflow_dispatch`) and verifies the **published** channels — the bytes users
actually install — instead of rebuilding source targets that per-PR CI already
smokes on every pull request.

A `resolve` job pins one immutable identity up front: the exact npm version
behind the channel dist-tag, the matching GitHub release tag, the canary version
recorded in that release's notes, and a snapshot of its `SHA256SUMS` (handed to
the matrix as a run artifact). Every lane consumes that pin, so a canary publish
landing mid-run can never make jobs disagree — it surfaces as an explicit
checksum or version mismatch instead. If the npm canary and the newest canary
pre-release diverge (one channel failed its last publish), the resolve job
emits a warning naming both versions.

| Lane                               | Unique signal                                                                                                                                         |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `npm <os>` (Linux, macOS, Windows) | Fresh `npm install -g` of the exact resolved version, `--version` assert, hermetic `doctor` in a throwaway home; then upgrade from the pinned stable. |
| `Archive <os>`                     | Download the release archive, verify it against the pinned `SHA256SUMS`, extract, and run `scripts/release/smoke-binary.sh`.                          |

Dispatch inputs: `channel` (`canary` default, or `stable`), `version` (exact npm
version override), and `deep_diagnostics` (runs `doctor --all`).

The npm lane retains the complete `doctor --json` report for both the fresh
install and the upgrade. `scripts/ci/verify-distribution-doctor.mjs` validates
the report's shape, counters and original exit code before judging distribution
health. Core checks (including the auth secret, embedded frontend and sibling
runtime) must be present and healthy. Missing optional host runtimes, version
managers and agent CLIs, plus zero Library locations in the empty home, are
reported separately: the published package does not install these prerequisites.
The script reads the row's keys (`env.label.tool` with `not-found` or
`cli-not-installed`), so a new tool needs no edit there, and a tool that was found
but does not work fails the lane.
Unexpected failures, missing core checks, malformed output and crashes fail the
lane. `deep_diagnostics` applies to both installations; provider, skills and MCP
failures remain fatal. The CLI's ordinary `doctor` exit semantics are unchanged.

Deliberate boundaries:

- No build or dependency caches — the lanes test published bytes and installer
  metadata, not source reproducibility.
- Homebrew and Scoop have no canary channel; their stable manifests are rendered
  and verified by the release pipeline (`update-homebrew.ts` / `update-scoop.ts`),
  so the nightly does not reinstall them.
- A migration/recovery lane against an older database is deferred until a
  checked-in, non-secret fixture policy exists.

A failed scheduled run opens or updates [one tracking issue](./ci.md#scheduled-run-tracking-issues);
npm debug logs and doctor JSON reports are uploaded only on failure and
retained for 14 days.
Reproduce a lane locally:

```bash
# npm lane (any OS with node)
npm install -g mangostudio@<exact-version>
mangostudio --version
doctor_status=0
mangostudio doctor --json > doctor.json || doctor_status=$?
node scripts/ci/verify-distribution-doctor.mjs doctor.json "$doctor_status"

# archive lane (substitute the resolved tag/platform)
gh release download v0.1.1-canary -p 'mangostudio-0.1.1-canary-linux-x64.tar.gz' -p SHA256SUMS
bun ./scripts/release/verify-checksum.ts SHA256SUMS mangostudio-0.1.1-canary-linux-x64.tar.gz
tar -xzf mangostudio-0.1.1-canary-linux-x64.tar.gz
scripts/release/smoke-binary.sh ./mangostudio <canary-version-from-release-notes>
```

The workflow contract (pinned identity, no caches, failure-only diagnostics) is
enforced by `scripts/tests/nightly-distribution-health.unit.test.ts`.

## Cutting a release

Releases are tag-driven. From an up-to-date `main`:

1. Stage the release — one command bumps every lockstep manifest (see
   [Version source](#version-source)), regenerates `CHANGELOG.md` with
   git-cliff, and re-runs `check:versions --expect` as a self-check:

   ```bash
   bun run release:prepare 0.2.0
   ```

2. Commit the staged tree as the release-prep commit (`cliff.toml` skips
   `chore(release)` commits, so it never re-enters a future changelog):

   ```bash
   git add -A && git commit -s -S -m "chore(release): v0.2.0"
   ```

3. Land that commit on `main` (via the normal PR flow), then tag it and push
   (the tag must match the committed version):

   ```bash
   git tag -s v0.2.0 -m "v0.2.0"
   git push origin v0.2.0
   ```

A tag whose commit lacks the changelog section or a lockstep version fails in
the `prepare` job before any artifact is produced, naming the fix
(`bun run release:prepare`). The same job refuses to release a commit that is
not an ancestor of `origin/main` or whose aggregate **`CI Gate` job in `ci.yml`** did
not conclude `success`. It resolves `ci.yml`'s own main-push run for the commit,
then reads that run's `CI Gate` job: a check name alone does not identify the
workflow that reported it.
A tag push cannot skip that provenance gate, and a still-running gate blocks it too —
wait for CI on main to
go green before pushing the tag. **`workflow_dispatch`** may set
`allow_unverified_source=true` only as a deliberate break-glass path (logged as a
workflow warning); use it when the CI run has aged out of the API but the commit
is still the intended release, and call out the bypass in the release notes.

`.github/workflows/release.yml` is designed to converge when a networked release
step flakes: **Re-run failed jobs** is always safe because channel jobs are
independent — one failing never blocks the others. Published npm versions are
skipped, and a re-run against an already-published GitHub Release verifies its
assets rather than re-uploading them — immutable releases mean nothing can be
clobbered onto one. A second `workflow_dispatch` for the same tag, as the legacy-token
recovery needs, builds the archives again with other bytes. The release keeps the first
ones: `github-release` fails if an asset is missing, names the ones that differ in a
warning, and the tap and the bucket get the checksums of the published release. Re-running
a job of an older release does not move a current-version name back (see
[Pre-release tags](#pre-release-tags)). For extra durability: build artifacts retain for 30 days, the `docker` job retries each
multi-arch push against the verified distribution artifact, and the always-run
`release-summary` job writes a per-channel ✅/❌ table naming the exact job to
re-run, plus auth/provenance outcomes for npm and crates.io.

It runs 14 jobs — preparation, the publish channels, the gates that verify them, and a final
summary, listed here in workflow order:

| Job               | What it does                                                                                                                                                                                                                                                                                                                                                                                      |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `prepare`         | Resolves the release version and source SHA, verifies versions are in lockstep with the tag and that `CHANGELOG.md` carries the release section (`check:versions --expect`), and requires the tagged commit to be a green ancestor of `origin/main` (the `CI Gate` job of `ci.yml`'s main-push run for that commit) unless dispatch sets `allow_unverified_source=true`.                          |
| `build`           | Builds the cargo runtime per target (`runtime-build.yml`), cross-compiles every hub binary and stages the runtimes beside them (`build.ts`), assembles the npm distribution (`pack-npm.ts`), and uploads binary archives plus `SHA256SUMS`.                                                                                                                                                       |
| `verify-build`    | Smoke-tests the freshly built linux-x64 archive (`smoke-binary.sh`) before any channel publishes, so a broken binary fails the release early. Gates `github-release`, `docker`, and `npm-publish`.                                                                                                                                                                                                |
| `github-release`  | Creates the GitHub Release with its assets in one call (`publish_release`); a re-run against an already-published release compares its assets by name and digest instead of re-uploading them, since immutable releases cannot be clobbered.                                                                                                                                                      |
| `docker`          | Stages Linux glibc and musl archives into `docker-ctx/` (`stage-docker-ctx.ts`) and publishes Bookworm and Alpine images for amd64 and arm64. It uses only `GITHUB_TOKEN` with `packages: write`.                                                                                                                                                                                                 |
| `verify-image`    | Pulls each published GHCR image (Bookworm and Alpine, amd64 and arm64) and boots it (`smoke-docker-image.sh`, which also checks the `tini` process model). Depends on `docker`; its matrix legs are non-blocking for the other channels.                                                                                                                                                          |
| `npm-publish`     | Publishes the platform packages, then the `mangostudio` wrapper via npm Trusted Publishing (OIDC) by default; already-published versions are skipped, transient failures are retried, and provenance is **required** (never silently dropped). A legacy `NPM_TOKEN` path exists only when `workflow_dispatch` sets `allow_legacy_npm_token=true` and is labeled `legacy-explicit` in the summary. |
| `homebrew`        | Renders `Formula/mangostudio.rb` from the published `SHA256SUMS` (`update-homebrew.ts`) and pushes it to `juliopolycarpo/homebrew-tap` (`push-dist-repo.ts`). No other job depends on it, so a tap failure never blocks npm or the Release.                                                                                                                                                       |
| `scoop`           | Renders `bucket/mangostudio.json` from the published `SHA256SUMS` (`update-scoop.ts`) and pushes it to `juliopolycarpo/scoop-bucket` (`push-dist-repo.ts`). No other job depends on it, so a bucket failure never blocks npm or the Release.                                                                                                                                                      |
| `cargo-publish`   | Publishes the `mangostudio` launcher crate (`crates/mangostudio-launcher`) to crates.io using Trusted Publishing OIDC. Already-published versions are skipped before minting credentials. A legacy `CARGO_REGISTRY_TOKEN` path exists only when `workflow_dispatch` sets `allow_legacy_cargo_token=true` and is labeled `legacy-explicit` in the summary. Non-blocking for other channels.        |
| `verify-release`  | Installs `mangostudio@<version>` from npm on Ubuntu, macOS, and Windows; downloads the matching release tarball, verifies `SHA256SUMS`, and runs `mangostudio --version`. Windows arm64 is published but not verified.                                                                                                                                                                            |
| `verify-cargo`    | Installs `mangostudio` from crates.io, points the launcher at the GitHub Release assets, and checks `mangostudio --version`. Depends on `cargo-publish`.                                                                                                                                                                                                                                          |
| `verify-homebrew` | Taps `juliopolycarpo/homebrew-tap`, `brew install`s the formula on macOS, and checks `mangostudio --version`. Depends on `homebrew`.                                                                                                                                                                                                                                                              |
| `release-summary` | Always runs (even when a channel fails) and writes a per-channel ✅/❌ status table plus auth/provenance rows to the run summary (`publish-summary.sh`), naming the exact job to re-run. Because the fan-out isolates failures, a partial release is recovered by re-running only the failed job(s).                                                                                              |

`workflow_dispatch` accepts an explicit `version` input for a manual run; it is
validated against the committed version the same way. Optional boolean inputs:
`allow_unverified_source` (skip main ancestry and `ci.yml` main-push `CI Gate` provenance —
break-glass only), `allow_legacy_cargo_token` (legacy crates.io token when OIDC
mint fails), and `allow_legacy_npm_token` (legacy npm token when Trusted
Publishing fails). Point the dispatch at a
`v*.*.*` tag ref (`gh workflow run release.yml --ref v0.2.0`) — the publish jobs
run in the tag-restricted [`release` environment](#release-environment), so a
dispatch from a branch is rejected before any channel publishes.

## npm distribution

`mangostudio` is a thin wrapper: its `bin/mangostudio.js` shim resolves the
`@mangostudio/cli-<os>-<cpu>` optional dependency npm installed for the host and
execs the prebuilt binary (esbuild-style). Each platform package carries the
binary (frontend embedded at build time). Builders live in
`scripts/lib/npm-pack.ts`; staging in `scripts/release/pack-npm.ts`.

`scripts/release/publish-npm.ts` owns npm publication. It checks
`npm view <name>@<version> version` before publishing, uses `npm publish --access
public --provenance` for new versions under `--provenance-policy required`
(stable and canary), retries transient network/5xx failures, and never retries a
403/version-conflict without first re-checking whether the version became
visible. Provenance rejection is fatal under `required` — there is no silent
downgrade. `--dry-run` prints the same decisions without publishing, and
`--tag <dist-tag>` publishes under a non-default dist-tag (the
[Canary channel](#canary-channel) uses `--tag canary` so `latest` never moves):

```bash
bun ./scripts/release/publish-npm.ts dist-npm --dry-run
bun ./scripts/release/publish-npm.ts dist-npm --tag canary --provenance-policy required
```

Release archives are accompanied by `SHA256SUMS`; the verification job checks the
runner-specific archive against that manifest before executing the extracted
binary's `--version` command.

## Docker image

`ghcr.io/juliopolycarpo/mangostudio:<version>` is the default Debian Bookworm
image and is built from the Linux glibc release archives rather than compiling
inside Docker. The release workflow extracts the `linux-x64`, `linux-arm64`,
`linux-x64-musl`, and `linux-arm64-musl` tarballs into `docker-ctx/`, then Docker
Buildx publishes two-platform manifests for the Bookworm and Alpine variants.
The bare version and `latest` tags point to Bookworm; Alpine is published under
the `-alpine` version suffix:

```bash
docker pull ghcr.io/juliopolycarpo/mangostudio:0.1.0
docker run -p 3001:3001 -v mango-data:/data \
  -e BETTER_AUTH_SECRET="$(openssl rand -base64 32)" \
  ghcr.io/juliopolycarpo/mangostudio:0.1.0

docker pull ghcr.io/juliopolycarpo/mangostudio:0.1.0-alpine
```

The image stores runtime state below `/data` by setting `HOME=/data`; mount that
path for config, SQLite, uploads, generated images, agent files, logs, and run
state. No extra registry secret is required because the release job grants
`packages: write` to the workflow `GITHUB_TOKEN`. On first publication, make the
GHCR package public in the repository package settings if public pulls are
desired.

The [Canary channel](#canary-channel) no longer updates Docker images. Existing
`canary` and `canary-<sha7>` GHCR tags remain available until manually removed,
but they do not track new `main` commits. Tagged releases still publish the full
Bookworm and Alpine image set.

## Homebrew tap

`brew install juliopolycarpo/tap/mangostudio` works on macOS and Linux via the
**shared** tap repo [`juliopolycarpo/homebrew-tap`](https://github.com/juliopolycarpo/homebrew-tap)
(`homebrew-<tap>` → `brew tap juliopolycarpo/tap`). It is shared so future
projects reuse the same distribution route: each project owns one
`Formula/<name>.rb` and a release job that rewrites only that file.

The `homebrew` job updates the formula on every tag push:

1. `scripts/release/update-homebrew.ts` parses `SHA256SUMS`, validates that all
   four `mangostudio-<version>-{darwin,linux}-{arm64,x64}.tar.gz` archives are
   present (failing loud on naming-contract drift), and renders
   `scripts/release/templates/mangostudio.rb.tmpl`.
2. `scripts/release/push-dist-repo.ts` clones the tap, copies the formula only
   if its content changed (re-runs are no-ops), commits as
   `github-actions[bot]`, and pushes with up to three attempts, rebasing onto
   the remote between each. It only ever touches the mapped files, never other
   formulas.

The formula installs the flat archive (`mangostudio` + `README.md`) into
`libexec` and symlinks the binary so the real executable path resolves correctly.

`push-dist-repo.ts` is distribution-agnostic — the [Scoop bucket](#scoop-bucket)
reuses it with a different `--repo` and `--file` mapping:

```bash
bun ./scripts/release/push-dist-repo.ts \
  --repo juliopolycarpo/homebrew-tap \
  --token-env DIST_REPOS_TOKEN \
  --message "mangostudio 0.1.0" \
  --file tap/Formula/mangostudio.rb:Formula/mangostudio.rb
```

The renderer is shared too: `scripts/release/template-renderer.ts` fills `{{VERSION}}`
and the per-platform `{{SHA_*}}` placeholders from `SHA256SUMS`, and the two thin
entrypoints (`update-homebrew.ts`, `update-scoop.ts`) bind it to their template and
placeholder map.

One-time setup (already done; documented for future projects):

1. Create the shared tap repo: `gh repo create juliopolycarpo/homebrew-tap --public`,
   seeded with a `README.md` and a `Formula/` directory.
2. Create a fine-grained PAT with **contents read/write on the tap repo** (and the
   Scoop bucket below) and save it as the **`DIST_REPOS_TOKEN`** secret on the
   `release` GitHub Environment.

## Scoop bucket

`scoop install mangostudio` works on Windows via the **shared** bucket repo
[`juliopolycarpo/scoop-bucket`](https://github.com/juliopolycarpo/scoop-bucket).
Users add the bucket once under the `juliopolycarpo` alias, then install any app
published there:

```powershell
scoop bucket add juliopolycarpo https://github.com/juliopolycarpo/scoop-bucket
scoop install mangostudio
```

Like the tap, it is shared so future projects reuse the same route: each project
owns one `bucket/<name>.json` and a release job that rewrites only that file.

The `scoop` job updates the manifest on every tag push, mirroring `homebrew`:

1. `scripts/release/update-scoop.ts` parses `SHA256SUMS`, validates that both
   `mangostudio-<version>-windows-{x64,arm64}.zip` archives are present (failing
   loud on naming-contract drift), and renders
   `scripts/release/templates/mangostudio.json.tmpl`. The manifest declares
   `"bin": "mangostudio.exe"`; Scoop's shim execs the real exe path.
2. `scripts/release/push-dist-repo.ts` clones the bucket, copies the manifest only
   if its content changed (re-runs are no-ops), commits as `github-actions[bot]`,
   and pushes with rebase-retry — the same machinery the tap uses.

The manifest also carries Scoop `checkver`/`autoupdate` metadata, so the
community excavator bots can refresh it from the GitHub release even if the push
job ever lags.

One-time setup (already done; documented for future projects):

1. Create the shared bucket repo: `gh repo create juliopolycarpo/scoop-bucket --public`,
   seeded with a `README.md` and a `bucket/` directory.
2. Extend the `DIST_REPOS_TOKEN` PAT with **contents read/write on the bucket
   repo** (the same PAT already covers the Homebrew tap).

## crates.io installs

`cargo binstall mangostudio` installs the prebuilt app binary directly from the
GitHub release archive matching the crate version and target. binstall extracts
only the `mangostudio` binary, so a binstall install has no execution host
beside it and cannot start stdio environments; extract the entire archive
[manually](../operations/deployment.md#manual-binary-deploy) or use
`cargo install` (below) for a complete install.

The binstall binary does not use the launcher
cache under `~/.mango/dist/`.

`cargo install mangostudio` builds the thin Rust launcher from
`crates/mangostudio-launcher/` with Rust 1.100.0 or newer. On first run it
downloads the platform archive matching the crate version from the GitHub
release into `~/.mango/dist/<version>/` (verified against `SHA256SUMS`, same
layout as the shell installer) and execs the real binary. Both install paths
report the same `mangostudio --version`. The workspace `[profile.release]` is
not part of the published crate, so the launcher manifest repeats it (fat LTO,
one codegen unit, stripped, `panic = "unwind"`, plus the overrides for the
packages it links). Without the copy `cargo install` builds with Cargo's default
release profile: 3.56 MB unstripped instead of 2.19 MB on linux-x64, in about
half the compile time (19 s against 37 s on 28 cores). Cargo ignores the table
inside the workspace and prints `warning: profiles for the non root package will
be ignored` on each command (rust-lang/cargo#8264); the warning is expected.
`scripts/tests/launcher-release-profile.unit.test.ts` fails when the copy drifts
from the root profile, and `scripts/release/verify-launcher-package.sh` checks
the packaged manifest. See
[`crates/mangostudio-launcher/README.md`](../../crates/mangostudio-launcher/README.md).

Design notes:

- binstall metadata maps Rust target triples to the release archive platform ids
  (`linux-x64`, `darwin-arm64`, `windows-x64`, and so on). The archives have a
  flat root, identical on every platform: `mangostudio` (or `mangostudio.exe`),
  `mangostudio-runtime`, and `README.md`. binstall installs only the first of
  those; manual extraction of the entire archive and `cargo install` deliver
  both binaries.
- musl is detected at compile time (`target_env = "musl"`); Alpine users should
  manually extract the matching `linux-x64-musl` or `linux-arm64-musl` archive
  and install `libstdc++` (`apk add libstdc++`), or compile the launcher with a
  musl toolchain. Stable `v0.1.1` has no installer-script assets.
- The root Rust CI lane (`.github/workflows/cargo-shim.yml`) triggers on every
  PR targeting `main`, but a cheap `changes` job skips the toolchain
  when no Rust path changed. It builds and tests the locked workspace on Linux,
  macOS and Windows at the shared Rust 1.100.0 minimum, checks Windows ARM64, and resolves the
  excluded fuzz workspace. Its `gate-unique` job reports `Cargo Shim Gate`. See
  [`ci.md`](./ci.md#branch-protection--required-checks) for the current required contexts.
- The `cargo-publish` release job checks crates.io before publishing and
  re-checks between retries, so workflow re-runs converge instead of failing on
  "version already exists".
- The [Canary channel](#canary-channel) no longer publishes crates.io canaries.
  See the [historical Cargo canary receipt](#historical-cargo-canary-receipt).

### Historical Cargo canary receipt

The pre-2026-09-16 publication record named a manually published `<root>-canary`
launcher and a frozen `v<root>-canary` GitHub pre-release. This is historical
evidence of that versioned pairing, not a promise that a current root version
has a canary crate or that a launcher resolves the newest canary. The launcher
constructs a release URL from its own exact crate version and makes three total
download attempts (two retries); `*-canary` launchers behave like stable ones:
a complete install of that exact version starts without a request, because a
release never changes under its version. Recheck the registry and matching assets before using an
old pairing today.

## Prerequisites

The [One-shot contract](#one-shot-contract) table lists every secret. In short:

- **`NPM_TOKEN`** — optional `release` environment secret: npm automation token
  with publish rights to `mangostudio` and the `@mangostudio/cli-*` platform
  packages, used only when a maintainer sets `allow_legacy_npm_token=true` on
  `workflow_dispatch`. Stable releases use Trusted Publishing OIDC
  (`release.yml`, environment `release`); canaries use OIDC through
  `canary.yml`, environment `canary`. Register both publisher rows on npmjs.com
  using the [one-time setup checklist](#one-time-setup-checklist).
- **`DIST_REPOS_TOKEN`** — `release` environment secret: fine-grained PAT with
  contents read/write on `juliopolycarpo/homebrew-tap` (see
  [Homebrew tap](#homebrew-tap)) and `juliopolycarpo/scoop-bucket` (see
  [Scoop bucket](#scoop-bucket)), checked in those jobs only. Delete any
  leftover repository-level copy after a green release through the environment.
- **`CARGO_REGISTRY_TOKEN`** optional legacy secret: crates.io API token with
  `publish-new` + `publish-update` scope, used only when a maintainer sets
  `allow_legacy_cargo_token=true` on `workflow_dispatch`. Prefer Trusted
  Publishing OIDC and revoke this token after a successful OIDC publish.

No token or write permission is needed for the changelog: it lands on `main` in
the release-prep commit before the tag exists, so the release workflow never
writes to the repository.

The npm publish jobs grant `id-token: write`, install Node ≥22.14
without a token-templated `registry-url`, publish via pinned `npx npm@11.21.2`, and
require `--provenance`. Release `npm-publish` uses Trusted Publishing OIDC when
configured on npmjs.com; the release summary reports `auth=oidc` or
`legacy-explicit` alongside crates.io.
