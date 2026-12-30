#!/usr/bin/env bun
// Build the cargo `mangostudio-runtime` for one or more release platforms and
// lay it out the way `bun run build --binary --runtime-dir <dir>` stages it:
// `<out>/<platform-id>/mangostudio-runtime[.exe]`. The distribution's runtime
// legs run this once per OS family; it verifies every binary it produces from
// its header, and asks it its version when this machine can run it.
// Dependency-free: CI runs it with `bun --no-install`.
// Usage: bun run build:runtime [--platform <ids>] [--os linux|darwin|windows] [--zig] [--rustup] [--dev] [--out <dir>] [--prebuilt-unstamped <path>]

import { chmodSync, copyFileSync, mkdirSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';

import { assertNoUnexpectedArguments, fatal, parseArgs, requiredEnv } from './lib/args';
import { ROOT_DIR } from './lib/config';
import { parseRuntimeProfile } from './lib/distribution-manifest';
import { captureCommand, runCommand } from './lib/exec';
import { header, log, success } from './lib/log';
import type { BinaryTarget } from './lib/release-targets';
import { resolveReleaseVersion } from './lib/release-version';
import { type RuntimeArtifactIdentity, writeRuntimeArtifactReceipt } from './lib/runtime-artifact';
import {
  assertUnstampedRuntime,
  cargoRuntimeBuildCommand,
  cargoRuntimeOutputPath,
  cargoTargetDir,
  hostPlatformId,
  prebuiltRuntimePath,
  runtimeBuildVersion,
  rustTargetTriple,
  selectRuntimeTargets,
  verifyRuntimeBinary,
} from './lib/runtime-build';
import { stampRuntimeFile } from './lib/runtime-stamp';
import { isCommitSha } from './lib/script-guards';

function printHelp(): never {
  console.log(`Usage: bun run build:runtime [--platform <ids>] [--os <os>] [--zig] [--rustup] [--dev] [--out <dir>]

Builds the cargo mangostudio-runtime into <out>/<platform-id>/mangostudio-runtime[.exe].

Flags:
  --platform <ids>  Comma- or space-separated platform ids (default: every platform)
  --os <os>         Keep only the selected platforms for linux, darwin, or windows
  --zig             Link Linux targets through cargo-zigbuild (glibc floor, musl toolchain)
  --rustup          Install each target's Rust standard library first (rustup target add)
  --dev             Stamp the runtime \`dev\`, the version a source checkout's hub accepts
  --out <dir>       Output directory (default: .mango/runtime)
  --artifact-profile <profile>  Record a verified artifact for a clean checkout at SOURCE_SHA
  --prebuilt-unstamped <path>  Use this unstamped runtime instead of running cargo (one platform).
                    Staging, stamping and every verification still run.
  --help            Show this help message`);
  process.exit(0);
}

async function buildOne(
  target: BinaryTarget,
  context: {
    outDir: string;
    version: string;
    zig: boolean;
    rustup: boolean;
    artifact?: RuntimeArtifactIdentity;
    /** An already verified unstamped binary that stands in for cargo's output. */
    prebuiltUnstamped?: string;
  }
): Promise<void> {
  let built: string;
  if (context.prebuiltUnstamped === undefined) {
    const command = cargoRuntimeBuildCommand(target.arch, { zig: context.zig });
    header(`Runtime ${target.arch} (${command.at(-1)})`);
    if (context.rustup) {
      const triple = rustTargetTriple(target.arch);
      const added = await runCommand(`rustup:${triple}`, ['rustup', 'target', 'add', triple], {
        cwd: ROOT_DIR,
      });
      if (added.exitCode !== 0) fatal(`rustup target add ${triple} exited ${added.exitCode}.`);
    }
    // The release version is not a compile input: cargo builds the same bytes for any version, and
    // the stamp is written into the staged copy below, so cargo's own output stays unstamped.
    const result = await runCommand(`runtime:${target.arch}`, command, { cwd: ROOT_DIR });
    if (result.exitCode !== 0) {
      fatal(`cargo exited ${result.exitCode} building the ${target.arch} runtime.`);
    }
    built = cargoRuntimeOutputPath(cargoTargetDir(ROOT_DIR), target);
  } else {
    // Only the compilation is skipped: the copy, the stamp, the slot read-back and every
    // verification below run on a reused base exactly as on cargo's output.
    built = context.prebuiltUnstamped;
    header(`Runtime ${target.arch} (prebuilt unstamped base ${built})`);
    try {
      assertUnstampedRuntime(built);
    } catch (caught) {
      fatal(caught instanceof Error ? caught.message : String(caught));
    }
  }

  const staged = prebuiltRuntimePath(context.outDir, target);
  mkdirSync(dirname(staged), { recursive: true });
  copyFileSync(built, staged);
  if (process.platform !== 'win32') chmodSync(staged, 0o755);
  try {
    stampRuntimeFile(staged, context.version);
  } catch (caught) {
    fatal(
      `Runtime ${target.arch} release stamp failed: ${caught instanceof Error ? caught.message : String(caught)}`
    );
  }

  const verification = await verifyRuntimeBinary({
    path: staged,
    target,
    version: context.version,
    hostPlatform: hostPlatformId(),
    // Only a zig link pins the floor; a plain host build links the host glibc.
    enforceGlibcFloor: context.zig,
  });
  if (verification.problems.length > 0) {
    fatal(`Runtime ${target.arch} failed verification:\n  ${verification.problems.join('\n  ')}`);
  }
  const { header: found, reportedVersion } = verification;
  if (context.artifact) {
    writeRuntimeArtifactReceipt(context.outDir, target, context.artifact, reportedVersion);
  }
  log(
    `  ${staged}: ${found?.format} ${found?.arch}${
      found?.maxGlibc ? `, max GLIBC_${found.maxGlibc}` : ''
    }${
      reportedVersion ? `, --version ${reportedVersion}` : ', not runnable here'
    }, ${statSync(staged).size} bytes`
  );
}

if (import.meta.main) {
  const { flags, values, positional } = parseArgs({
    booleanFlags: ['--zig', '--rustup', '--dev'],
    valueFlags: ['--platform', '--os', '--out', '--artifact-profile', '--prebuilt-unstamped'],
  });
  if (flags['--help']) printHelp();
  assertNoUnexpectedArguments(positional);

  let targets: BinaryTarget[];
  let version: string;
  let artifact: RuntimeArtifactIdentity | undefined;
  try {
    targets = selectRuntimeTargets(values['--platform'], values['--os']);
    version = runtimeBuildVersion({ dev: flags['--dev'] ?? false }, resolveReleaseVersion);
    const profile = values['--artifact-profile'];
    if (profile !== undefined) {
      const sourceSha = requiredEnv('SOURCE_SHA');
      const checkout = await captureCommand(['git', 'rev-parse', 'HEAD'], { cwd: ROOT_DIR });
      if (
        checkout.exitCode !== 0 ||
        !isCommitSha(sourceSha) ||
        checkout.stdout.trim() !== sourceSha
      ) {
        throw new Error(
          `expected runtime checkout: full SOURCE_SHA ${sourceSha} | received: ${checkout.stdout.trim() || checkout.stderr.trim()}`
        );
      }
      const status = await captureCommand(
        ['git', 'status', '--porcelain', '--untracked-files=normal'],
        {
          cwd: ROOT_DIR,
        }
      );
      if (status.exitCode !== 0 || status.stdout.trimEnd()) {
        throw new Error(
          `expected clean runtime checkout for SOURCE_SHA ${sourceSha} | received: ${status.stdout.trimEnd() || status.stderr.trim() || `git status exit ${status.exitCode}`}`
        );
      }
      artifact = { sourceSha, version, profile: parseRuntimeProfile(profile) };
    }
  } catch (caught) {
    fatal(caught instanceof Error ? caught.message : String(caught));
  }
  if (targets.length === 0) fatal('No runtime platform matches --platform and --os.');
  const prebuiltUnstamped = values['--prebuilt-unstamped'];
  // One file cannot stand in for several platforms' cargo output.
  if (prebuiltUnstamped !== undefined && targets.length !== 1) {
    fatal(
      `expected --prebuilt-unstamped with exactly one platform | received: ${targets.map((target) => target.arch).join(', ')}`
    );
  }

  const out = values['--out'] ?? join('.mango', 'runtime');
  const outDir = isAbsolute(out) ? out : join(ROOT_DIR, out);
  for (const target of targets) {
    await buildOne(target, {
      outDir,
      version,
      zig: flags['--zig'] ?? false,
      rustup: flags['--rustup'] ?? false,
      artifact,
      prebuiltUnstamped,
    });
  }
  success(`Built ${targets.length} runtime(s) at v${version} into ${outDir}`);
}
