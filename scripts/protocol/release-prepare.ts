/**
 * `bun run protocol:release:prepare <version>`: moves every protocol manifest
 * to one version, refreshes Cargo.lock and the fuzz workspace's own lock, and regenerates
 * `packages/protocol/CHANGELOG.md` with the new tag applied to the unreleased
 * commits. Nothing is committed or tagged; the printed commands do that after
 * review.
 *
 * The tag is `protocol-v<version>`, not `v<version>`: the application's release
 * train owns the bare `v*` tags and `.github/workflows/release.yml` fires on
 * them.
 *
 * @example
 * bun run protocol:release:prepare 0.2.1
 */

import { parseScriptArgsOrExit } from '../lib/args';
import { ROOT_DIR } from '../lib/config';
import { PROTOCOL_CHANGELOG, PROTOCOL_CLIFF_CONFIG, protocolTag } from '../lib/protocol';
import { fatal, runCommand, runSequential } from '../lib/runner';
import { assertLockstep, readVersions, writeVersions } from './versions';

/** The excluded fuzz workspace's manifest, whose own lock also records the protocol version. */
const FUZZ_MANIFEST = 'crates/mango-protocol/fuzz/Cargo.toml';

const USAGE = 'Usage: bun run protocol:release:prepare <version>';
const [version] = parseScriptArgsOrExit({ maxPositionals: 1 }, USAGE).positional;
if (!version) {
  fatal(USAGE);
}

const tag = protocolTag(version);

await writeVersions(version);
const results = await runSequential([
  () => runCommand('cargo update -w', ['cargo', 'update', '--workspace'], { cwd: ROOT_DIR }),
  // The fuzz workspace is excluded from the root one and records mango-protocol's version in
  // its own lock; without this the next `cargo metadata --locked` on it exits 101.
  () =>
    runCommand(
      'cargo update -w (fuzz)',
      ['cargo', 'update', '--workspace', '--manifest-path', FUZZ_MANIFEST],
      { cwd: ROOT_DIR }
    ),
  () =>
    runCommand(
      'git-cliff',
      [
        'bunx',
        'git-cliff',
        '--config',
        PROTOCOL_CLIFF_CONFIG,
        '--tag',
        tag,
        // Prepend the new section; never regenerate the file. The 0.1.0 and
        // 0.2.0 sections were generated upstream, before the tree moved into
        // this repository, and cannot be reproduced from here: those commits
        // carry the upstream root-relative paths. See the note at the bottom of
        // packages/protocol/cliff.toml.
        '--unreleased',
        '--prepend',
        PROTOCOL_CHANGELOG,
      ],
      { cwd: ROOT_DIR }
    ),
]);
if (results.some((result) => result.exitCode !== 0)) process.exit(1);
assertLockstep(await readVersions(), version);

console.log(`
Prepared ${version}. Review the diff, commit it on a preparation branch,
and merge it through a pull request. After it lands on main:

  git switch main
  git pull --ff-only origin main
  bun ./scripts/protocol/check-versions.ts ${version}
  git tag -s ${tag} -m "${tag}"
  git push origin ${tag}

Tag the commit that landed on main, not the preparation branch commit.
`);
