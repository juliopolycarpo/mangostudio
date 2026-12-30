#!/usr/bin/env bun
// Render the Homebrew formula for one release: fill the formula template with
// the version and the per-platform archive checksums from SHA256SUMS.

import { join } from 'node:path';

import {
  renderDistManifest,
  runManifestCommand,
  type ShaPlaceholderMap,
} from './template-renderer';

export const HOMEBREW_FORMULA_TEMPLATE_PATH = join(
  import.meta.dir,
  'templates',
  'mangostudio.rb.tmpl'
);

/** Template placeholders mapped to the release platform whose archive checksum fills them. */
export const HOMEBREW_SHA_PLACEHOLDERS: ShaPlaceholderMap = {
  SHA_DARWIN_ARM64: 'darwin-arm64',
  SHA_DARWIN_X64: 'darwin-x64',
  SHA_LINUX_ARM64: 'linux-arm64',
  SHA_LINUX_X64: 'linux-x64',
};

export interface RenderHomebrewFormulaInput {
  readonly version: string;
  /** Raw SHA256SUMS manifest content. */
  readonly manifest: string;
  readonly template: string;
}

/**
 * Fill the formula template with the release version and the four platform
 * checksums. Throws when the version is not semver, when SHA256SUMS is missing
 * an expected archive (naming-contract drift), or when a placeholder survives.
 * // Usage: renderHomebrewFormula({ version: '1.2.3', manifest, template })
 */
export function renderHomebrewFormula(input: RenderHomebrewFormulaInput): string {
  return renderDistManifest({ ...input, shaPlaceholders: HOMEBREW_SHA_PLACEHOLDERS });
}

if (import.meta.main) {
  runManifestCommand({
    script: 'update-homebrew.ts',
    label: 'Homebrew formula',
    destination: 'the Homebrew tap',
    templatePath: HOMEBREW_FORMULA_TEMPLATE_PATH,
    shaPlaceholders: HOMEBREW_SHA_PLACEHOLDERS,
    defaultOut: join('Formula', 'mangostudio.rb'),
  });
}
