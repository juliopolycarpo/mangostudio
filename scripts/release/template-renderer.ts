// Shared renderer for distribution manifests (Homebrew formula, Scoop manifest).
// Each channel owns a template plus a map of {{SHA_*}} placeholders to release
// platforms; this fills {{VERSION}} and those checksums from a release's
// SHA256SUMS, failing loud on naming-contract drift or any unfilled placeholder.

import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import type { ReleasePlatformId } from '../lib/release-targets';
import { filterBinaryTargets, releaseArchiveFileName } from '../lib/release-targets';
import { isValidSemver, normalizeVersion, resolveReleaseVersion } from '../lib/release-version';
import { assertNoUnexpectedArguments, error, parseArgs, success } from '../lib/runner';
import { findChecksum } from './verify-checksum';

/** Template placeholder name (without braces) → the release platform whose
 * archive checksum fills it. // Usage: { SHA_WINDOWS_X64: 'windows-x64' } */
export type ShaPlaceholderMap = Readonly<Record<string, ReleasePlatformId>>;

export interface RenderDistManifestInput {
  readonly version: string;
  /** Raw SHA256SUMS manifest content. */
  readonly manifest: string;
  readonly template: string;
  readonly shaPlaceholders: ShaPlaceholderMap;
}

/**
 * Fill a manifest template with the release version and the per-platform archive
 * checksums named by `shaPlaceholders`. Throws when the version is not semver,
 * when SHA256SUMS is missing an expected archive (naming-contract drift), or when
 * any `{{…}}` placeholder survives.
 * // Usage: renderDistManifest({ version, manifest, template, shaPlaceholders })
 */
export function renderDistManifest(input: RenderDistManifestInput): string {
  const version = normalizeVersion(input.version);
  if (!isValidSemver(version)) {
    throw new Error(`Invalid release version "${input.version}". Expected semver like 1.2.3.`);
  }

  let rendered = input.template.replaceAll('{{VERSION}}', version);
  for (const [placeholder, platformId] of Object.entries(input.shaPlaceholders)) {
    const [target] = filterBinaryTargets(platformId);
    if (!target) throw new Error(`Unknown release platform: ${platformId}`);
    const assetName = releaseArchiveFileName(version, target);
    rendered = rendered.replaceAll(`{{${placeholder}}}`, findChecksum(input.manifest, assetName));
  }

  const leftover = rendered.match(/\{\{[^}]*\}\}/);
  if (leftover) {
    throw new Error(`Manifest template placeholder ${leftover[0]} was not filled`);
  }
  return rendered;
}

/** Resolve a `--sums` argument to the SHA256SUMS file, accepting either the file
 * itself or the release-assets directory that contains it. */
function resolveManifestPath(sumsPath: string): string {
  return statSync(sumsPath).isDirectory() ? join(sumsPath, 'SHA256SUMS') : sumsPath;
}

/** What one channel's renderer command differs in. */
export interface ManifestCommand {
  /** Entrypoint file name, for the usage line. */
  readonly script: string;
  /** What is rendered, e.g. "Homebrew formula". */
  readonly label: string;
  /** Where the rendered file goes, for the help text: "the Homebrew tap". */
  readonly destination: string;
  readonly templatePath: string;
  readonly shaPlaceholders: ShaPlaceholderMap;
  readonly defaultOut: string;
}

function renderManifestFile(command: ManifestCommand): void {
  const { flags, values, positional } = parseArgs({ valueFlags: ['--version', '--sums', '--out'] });
  if (flags['--help']) {
    console.log(`Usage: bun ./scripts/release/${command.script} --sums <SHA256SUMS|assets-dir> [options]

Renders ${command.defaultOut} for ${command.destination} from the release checksums.

Flags:
  --sums <path>     SHA256SUMS file or the release-assets directory containing it (required)
  --version <semver> Release version (default: VERSION env or root package.json)
  --out <path>      Output path (default: ${command.defaultOut})
  --help            Show this help message`);
    return;
  }
  assertNoUnexpectedArguments(positional);
  if (!values['--sums']) throw new Error('--sums <SHA256SUMS|assets-dir> is required.');

  const version = values['--version'] ?? resolveReleaseVersion();
  const outPath = values['--out'] ?? command.defaultOut;
  const rendered = renderDistManifest({
    version,
    manifest: readFileSync(resolveManifestPath(values['--sums']), 'utf8'),
    template: readFileSync(command.templatePath, 'utf8'),
    shaPlaceholders: command.shaPlaceholders,
  });

  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, rendered);
  success(`${command.label} for v${normalizeVersion(version)} written to ${outPath}`);
}

/**
 * Runs a channel's renderer command: parse the arguments, render the template
 * and write the file. A failure is printed and exits 1.
 * // Usage: if (import.meta.main) runManifestCommand({ script: 'update-scoop.ts', … })
 */
export function runManifestCommand(command: ManifestCommand): void {
  try {
    renderManifestFile(command);
  } catch (caught) {
    error(caught instanceof Error ? caught.message : String(caught));
    process.exit(1);
  }
}
