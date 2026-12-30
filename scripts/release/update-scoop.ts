#!/usr/bin/env bun
// Render the Scoop manifest for one release: fill the manifest template with the
// version and the per-architecture Windows archive checksums from SHA256SUMS.

import { join } from 'node:path';

import {
  renderDistManifest,
  runManifestCommand,
  type ShaPlaceholderMap,
} from './template-renderer';

export const SCOOP_MANIFEST_TEMPLATE_PATH = join(
  import.meta.dir,
  'templates',
  'mangostudio.json.tmpl'
);

/** Template placeholders mapped to the Windows release platform whose archive checksum fills them. */
export const SCOOP_SHA_PLACEHOLDERS: ShaPlaceholderMap = {
  SHA_WINDOWS_X64: 'windows-x64',
  SHA_WINDOWS_ARM64: 'windows-arm64',
};

export interface RenderScoopManifestInput {
  readonly version: string;
  /** Raw SHA256SUMS manifest content. */
  readonly manifest: string;
  readonly template: string;
}

/**
 * Fill the Scoop manifest template with the release version and both Windows
 * architecture checksums. Throws when the version is not semver, when SHA256SUMS
 * is missing an expected `.zip` archive (naming-contract drift), or when a
 * `{{…}}` placeholder survives. Scoop's own `$version`/`$sha256`/`$basename`
 * autoupdate tokens use single `$` and are left untouched.
 * // Usage: renderScoopManifest({ version: '1.2.3', manifest, template })
 */
export function renderScoopManifest(input: RenderScoopManifestInput): string {
  return renderDistManifest({ ...input, shaPlaceholders: SCOOP_SHA_PLACEHOLDERS });
}

if (import.meta.main) {
  runManifestCommand({
    script: 'update-scoop.ts',
    label: 'Scoop manifest',
    destination: 'the Scoop bucket',
    templatePath: SCOOP_MANIFEST_TEMPLATE_PATH,
    shaPlaceholders: SCOOP_SHA_PLACEHOLDERS,
    defaultOut: join('bucket', 'mangostudio.json'),
  });
}
