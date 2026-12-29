/**
 * Packs the publishable `@mangostudio/protocol` tarball.
 *
 * `npm pack` cannot be run in `packages/protocol` directly: the workspace
 * manifest's `exports` points at `src/`, which the tarball does not ship, and
 * npm does not apply the `publishConfig.exports` override that would fix it
 * (measured on npm 11.19.0 — see `package-contents.ts`). So the package is
 * staged into a directory whose manifest already carries the published map, and
 * packed there. The same shape `scripts/release/pack-npm.ts` uses for the CLI.
 *
 * Prints the tarball path on the last line of stdout, so a caller can read it.
 *
 * @example
 * bun ./scripts/protocol/pack.ts --out .mango/out/protocol
 */

import { cp, mkdir, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { parseScriptArgsOrExit } from '../lib/args';
import { ROOT_DIR } from '../lib/config';
import { assertSafeToDelete } from '../lib/fs-assert';
import { fatal, info, runCommand } from '../lib/runner';
import { type ProtocolManifest, publishedManifest, type RootCatalogs } from './package-contents';

const PACKAGE_DIR = join(ROOT_DIR, 'packages', 'protocol');
const DEFAULT_OUT = join(ROOT_DIR, '.mango', 'out', 'protocol');

const { values } = parseScriptArgsOrExit(
  { valueFlags: ['--out'] },
  'Usage: bun run protocol:pack [--out <dir>]'
);
const outDir = values['--out'] ? join(ROOT_DIR, values['--out']) : DEFAULT_OUT;
const stageDir = join(outDir, 'package');

// `outDir` is removed below, so refuse `--out .` before the build spends any time.
try {
  assertSafeToDelete(outDir, { rootDir: ROOT_DIR, label: 'protocol package output' });
} catch (caught) {
  fatal(caught instanceof Error ? caught.message : String(caught));
}

const build = await runCommand('protocol:build', ['bun', './build.ts'], { cwd: PACKAGE_DIR });
if (build.exitCode !== 0) process.exit(build.exitCode);

await rm(outDir, { recursive: true, force: true });
await mkdir(stageDir, { recursive: true });

const manifest = (await Bun.file(join(PACKAGE_DIR, 'package.json')).json()) as ProtocolManifest;
let staged: Record<string, unknown>;
try {
  const roots = (await Bun.file(join(ROOT_DIR, 'package.json')).json()) as RootCatalogs;
  staged = publishedManifest(manifest, roots);
} catch (caught) {
  fatal(caught instanceof Error ? caught.message : String(caught));
}
await Bun.write(join(stageDir, 'package.json'), `${JSON.stringify(staged, null, 2)}\n`);

// Read off `files` rather than restated: npm packs only what the staging
// directory holds, so an entry added to the manifest and forgotten here would
// ship a tarball missing it with nothing reporting the gap.
for (const entry of manifest.files ?? []) {
  const source = join(PACKAGE_DIR, entry);
  // `build.ts` refuses to finish without dist/, schema/ and LICENSE, so a
  // missing entry here means `files` names something the build never produced.
  if (!(await Bun.file(source).exists()) && !(await directoryExists(source))) {
    fatal(
      `packages/protocol/${entry} does not exist; "files" names it but the build produced nothing.`
    );
  }
  await cp(source, join(stageDir, entry), { recursive: true });
}

const pack = await runCommand(
  'npm pack',
  ['npm', 'pack', '--pack-destination', outDir, '--ignore-scripts', '--silent'],
  { cwd: stageDir }
);
if (pack.exitCode !== 0) process.exit(pack.exitCode);

const tarball = (await readdir(outDir)).find((entry) => entry.endsWith('.tgz'));
if (!tarball) fatal(`npm pack wrote no tarball into ${outDir}; expected one *.tgz.`);

info(`staged ${manifest.name}@${manifest.version} in ${stageDir}`);
console.log(join(outDir, tarball));

/** `Bun.file().exists()` answers false for a directory; `readdir` is the probe. */
async function directoryExists(path: string): Promise<boolean> {
  try {
    await readdir(path);
    return true;
  } catch {
    return false;
  }
}
