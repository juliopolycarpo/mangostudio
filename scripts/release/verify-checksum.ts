#!/usr/bin/env bun
// Verify one release asset against the SHA256SUMS manifest shipped beside it.

import { readFileSync } from 'node:fs';
import { basename } from 'node:path';

import { error, success } from '../lib/runner';
import { sha256OfFile } from '../lib/script-guards';

/** Find an asset checksum in a sha256sum-compatible manifest. // Usage: findChecksum(manifest, 'app.tar.gz') */
export function findChecksum(manifest: string, assetName: string): string {
  for (const line of manifest.split(/\r?\n/)) {
    // Keep in lockstep with archive-assets.ts, the Cargo launcher, the mangostudio.dev
    // install scripts, and dry-run-checksums.ts; see scripts/tests/support/SHA256SUMS.sample.
    const match = line.trim().match(/^([a-fA-F0-9]{64})\s+\*?(.+)$/);
    if (match?.[2] === assetName) return match[1].toLowerCase();
  }

  throw new Error(`SHA256SUMS does not contain ${assetName}`);
}

const USAGE = 'Usage: bun ./scripts/release/verify-checksum.ts SHA256SUMS asset-file';

const main = (): void => {
  const args = process.argv.slice(2);
  if (args.includes('--help')) {
    console.log(USAGE);
    return;
  }
  const [manifestPath, assetPath, ...extra] = args;
  // An unset variable or a glob that matched two files must not exit 0: nothing was verified.
  if (!manifestPath || !assetPath || extra.length > 0) {
    throw new Error(
      `expected arguments: one manifest and one asset | received: ${JSON.stringify(args)}\n${USAGE}`
    );
  }

  const expected = findChecksum(readFileSync(manifestPath, 'utf8'), basename(assetPath));
  const actual = sha256OfFile(assetPath);
  if (actual !== expected) throw new Error(`Checksum mismatch for ${basename(assetPath)}`);
  success(`Checksum verified: ${basename(assetPath)}`);
};

if (import.meta.main) {
  try {
    main();
  } catch (caught) {
    error(caught instanceof Error ? caught.message : String(caught));
    process.exit(1);
  }
}
