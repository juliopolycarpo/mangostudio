import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { ROOT_DIR } from '../lib/config';
import {
  needsCompiledProtocolValidation,
  PROTOCOL_CHANGELOG,
  PROTOCOL_CLIFF_CONFIG,
  PROTOCOL_IMPORT_TIP,
  PROTOCOL_PATHS,
  PROTOCOL_PROSE_GUIDES,
  PROTOCOL_TAG_PREFIX,
  PROTOCOL_TRIGGER_FILES,
  protocolTag,
  protocolVersion,
  touchesProtocolSurface,
} from '../lib/protocol';
import {
  protocolCheckTasks,
  protocolTestTasks,
  selectLanes,
  type ToolchainProbe,
} from '../protocol/tasks';
import { LANE_SET_OS_MATRIX } from './support/lane-set-workflows';
import { readText } from './support/read-text';
import { useScratchDirs } from './support/scratch-dirs';
import { extractJobBlock, extractOnBlock, extractStepBlocks } from './support/workflow-blocks';

// Every temporary directory below is removed after its test.
const makeDir = useScratchDirs();

// The protocol ships on its own version line from inside this repository. These
// tests pin the two things that silently break when it does not: the tag prefix
// that keeps its releases out of the application's `release.yml`, and the path
// set that decides which lanes a change runs.

describe('protocol release train', () => {
  test('tags are prefixed so the application release workflow never sees them', () => {
    // release.yml triggers on an anchored `v*.*.*`; `protocol-v0.2.1` cannot match it.
    expect(PROTOCOL_TAG_PREFIX).toBe('protocol-v');
    expect(protocolTag('0.2.1')).toBe('protocol-v0.2.1');
    expect(protocolTag('v0.2.1')).toBe('protocol-v0.2.1');
    expect(readText('.github/workflows/release.yml')).toContain('- "v*.*.*"');
  });

  test('protocolVersion is the inverse for a protocol tag and null for anything else', () => {
    expect(protocolVersion('protocol-v0.2.1')).toBe('0.2.1');
    expect(protocolVersion('protocol-v1.0.0-rc.1')).toBe('1.0.0-rc.1');
    expect(protocolVersion('v0.2.1')).toBeNull();
  });

  test('the changelog and its git-cliff config sit beside the package', () => {
    expect(PROTOCOL_CHANGELOG).toBe('packages/protocol/CHANGELOG.md');
    expect(PROTOCOL_CLIFF_CONFIG).toBe('packages/protocol/cliff.toml');
    expect(Bun.file(PROTOCOL_CHANGELOG).size).toBeGreaterThan(0);
    expect(Bun.file(PROTOCOL_CLIFF_CONFIG).size).toBeGreaterThan(0);
  });
});

describe('touchesProtocolSurface', () => {
  test.each([
    'spec/schema/1/protocol.json',
    'packages/protocol/src/session.ts',
    'crates/mango-protocol/src/codec.rs',
    'crates/mango-protocol/fuzz/fuzz_targets/validate.rs',
    'docs/protocol/conformance.md',
    'scripts/protocol/check.ts',
    'Cargo.toml',
    'Cargo.lock',
    'deny.toml',
    'rustfmt.toml',
    'rust-toolchain.toml',
    'scripts/lib/protocol.ts',
  ])('claims %s', (file) => {
    expect(touchesProtocolSurface([file])).toBe(true);
  });

  test.each([
    'apps/frontend/src/main.tsx',
    'package.json',
    'crates/mangostudio-launcher/src/main.rs',
    'docs/architecture/overview.md',
    'scripts/check.ts',
  ])('leaves %s alone', (file) => {
    expect(touchesProtocolSurface([file])).toBe(false);
  });

  test('an empty change set touches nothing', () => {
    expect(touchesProtocolSurface([])).toBe(false);
  });

  test('every declared path and root file exists, so a rename cannot leave a dead rule', () => {
    // The same list drives the scoped-run predicate here and the CI path filter;
    // a directory renamed in one place and not the other fails open — no lane
    // runs, and nothing says so.
    for (const entry of [...PROTOCOL_PATHS, ...PROTOCOL_TRIGGER_FILES]) {
      expect(existsSync(join(ROOT_DIR, entry)), `${entry} is declared but does not exist`).toBe(
        true
      );
    }
    // Trailing slash matters: without it `spec` would also claim `special/`.
    expect(PROTOCOL_PATHS.every((prefix) => prefix.endsWith('/'))).toBe(true);
    expect(PROTOCOL_TRIGGER_FILES.every((file) => !file.endsWith('/'))).toBe(true);
  });
});

describe('selectLanes', () => {
  test('runs both halves by default, with formatting on', () => {
    expect(selectLanes([])).toEqual({ typescript: true, rust: true, format: true });
  });

  test('--ts-only and --rs-only each narrow to one half', () => {
    expect(selectLanes(['--ts-only'])).toEqual({
      typescript: true,
      rust: false,
      format: true,
    });
    expect(selectLanes(['--rs-only'])).toEqual({
      typescript: false,
      rust: true,
      format: true,
    });
  });

  test('--skip-format drops the formatter without changing the halves', () => {
    expect(selectLanes(['--skip-format'])).toEqual({
      typescript: true,
      rust: true,
      format: false,
    });
  });

  test('refuses both narrowing flags rather than resolving to nothing', () => {
    expect(() => selectLanes(['--ts-only', '--rs-only'])).toThrow(
      'Received both --ts-only and --rs-only; expected at most one, or neither to run both halves.'
    );
  });
});

describe('protocol lane selection', () => {
  const labels = (tasks: ReadonlyArray<{ label: string }>): string[] =>
    tasks.map((task) => task.label);

  // Injected rather than read from PATH, so these assertions describe the same
  // machine whether or not the developer running them has a Rust toolchain.
  const INSTALLED: ToolchainProbe = { cargo: true, cargoHack: true };
  const BARE: ToolchainProbe = { cargo: false, cargoHack: false };

  test('--ts-only produces no cargo lane, whatever the machine has installed', () => {
    // This is what scripts/check.ts and scripts/test.ts pass: CI's Check job has
    // a 10-minute budget and GitHub's Linux runners ship a Rust toolchain, so a
    // lane gated only on `hasCargo()` would run the 25-minute half there.
    for (const label of labels(protocolCheckTasks(['--ts-only']))) {
      expect(label).not.toContain('clippy');
      expect(label).not.toContain('rustfmt');
      expect(label).not.toContain('powerset');
      expect(label).not.toContain('roundtrip');
    }
    for (const label of labels(protocolTestTasks(['--ts-only']))) {
      expect(label).not.toContain('cargo');
    }
  });

  test('the --ts-only check lane still typechecks, verifies the spec and the fixtures', () => {
    expect(protocolCheckTasks(['--ts-only'])[0]?.cmd).toEqual([
      'turbo',
      'run',
      'check:quick',
      'typecheck:with-deps',
      '--ui=stream',
      '--filter=@mangostudio/protocol',
    ]);
    expect(labels(protocolCheckTasks(['--ts-only']))).toEqual([
      'protocol:workspace',
      'protocol:cycles',
      'protocol:versions',
      'protocol:verify-spec',
      'protocol:schema-equality',
      'protocol:fixtures:chunks',
      'protocol:fixtures:ssh-argv',
      'protocol:fixtures:catalog-example',
    ]);
  });

  test('the protocol cycle scan is a direct command, not a Turbo task', () => {
    const cycles = protocolCheckTasks(['--ts-only']).find(
      (task) => task.label === 'protocol:cycles'
    );
    expect(cycles?.cmd).toEqual(['bun', 'scripts/check-import-cycles.ts', 'packages/protocol']);
  });

  test('a narrowed schema-equality run is told so, rather than shelling out to cargo', () => {
    const equality = protocolCheckTasks(['--ts-only']).find(
      (task) => task.label === 'protocol:schema-equality'
    );
    expect(equality?.cmd).toContain('--ts-only');
  });

  test('--rs-only drops the TypeScript lanes and the cross-language round trip', () => {
    const cmds = labels(protocolCheckTasks(['--rs-only'], INSTALLED));
    expect(cmds).not.toContain('protocol:workspace');
    expect(cmds).not.toContain('protocol:cycles');
    expect(cmds).not.toContain('protocol:verify-spec');
    // The round trip drives the Rust decoder from the TypeScript encoder, so it
    // belongs to neither half alone.
    expect(cmds).not.toContain('protocol:roundtrip');
  });

  test('the TypeScript test lane is scoped to the package and never enables interop', () => {
    const [suite] = protocolTestTasks(['--ts-only']);
    expect(suite?.cmd).toEqual(['bun', 'test', '--timeout', '15000', 'packages/protocol']);
    expect(suite?.env).toBeUndefined();
  });

  test('extra bun arguments are appended after the package path', () => {
    const [suite] = protocolTestTasks(['--ts-only'], ['--test-name-pattern', 'codec']);
    expect(suite?.cmd.slice(-3)).toEqual(['packages/protocol', '--test-name-pattern', 'codec']);
  });

  // An empty task list is reported as "All tasks passed." A run narrowed to
  // Rust that produced one was therefore a green over nothing — the one shape
  // where the graceful skip below is a false positive rather than a courtesy.
  test('--rs-only without cargo is refused, not silently reduced to nothing', () => {
    expect(() => protocolCheckTasks(['--rs-only'], BARE)).toThrow(
      'Received --rs-only but cargo is not on PATH; install a Rust toolchain, or drop the flag to run the TypeScript half.'
    );
    expect(() => protocolTestTasks(['--rs-only'], [], BARE)).toThrow(
      'Received --rs-only but cargo is not on PATH; install a Rust toolchain, or drop the flag to run the TypeScript half.'
    );
  });

  test('a combined run without cargo still degrades to the TypeScript half', () => {
    // The courtesy this repository documents: a contributor with no Rust
    // toolchain gets `bun run check` passing on the half they can run.
    expect(labels(protocolCheckTasks([], BARE))).toEqual([
      'protocol:workspace',
      'protocol:cycles',
      'protocol:versions',
      'protocol:verify-spec',
      'protocol:schema-equality',
      'protocol:fixtures:chunks',
      'protocol:fixtures:ssh-argv',
      'protocol:fixtures:catalog-example',
    ]);
    expect(labels(protocolTestTasks([], [], BARE))).toEqual(['protocol:bun-test']);
  });

  test('--ts-only without cargo is unaffected, since it asked for no Rust', () => {
    expect(() => protocolCheckTasks(['--ts-only'], BARE)).not.toThrow();
    expect(() => protocolTestTasks(['--ts-only'], [], BARE)).not.toThrow();
  });

  test('the feature-powerset lane appears only when cargo-hack is installed', () => {
    const powerset = (probe: ToolchainProbe): string[] =>
      labels(protocolCheckTasks(['--rs-only'], probe)).filter((label) =>
        label.startsWith('protocol:feature-powerset')
      );
    expect(powerset(INSTALLED)).toEqual(['protocol:feature-powerset']);
    expect(powerset({ cargo: true, cargoHack: false })).toEqual([]);
  });

  test('the tokio feature enables the optional Windows bindings', () => {
    const manifest = Bun.TOML.parse(readText('crates/mango-protocol/Cargo.toml')) as {
      features: Record<string, string[]>;
      target?: Record<string, { dependencies?: Record<string, { optional?: boolean }> }>;
    };
    const bindings = manifest.target?.['cfg(windows)']?.dependencies?.['windows-sys'];
    expect(
      bindings,
      `(protocol Cargo.toml): expected optional Windows bindings | received: ${JSON.stringify(bindings)}`
    ).toMatchObject({ optional: true });
    expect(
      manifest.features.tokio,
      `(protocol Cargo.toml): expected tokio to enable dep:windows-sys | received: ${JSON.stringify(manifest.features.tokio)}`
    ).toContain('dep:windows-sys');
  });

  // Where CI runs each local protocol check. Every entry of `shimWorkspace` is one
  // workspace-wide command in cargo-shim.yml's `workspace` job, a superset of the
  // `-p mango-protocol` task. `shimUbuntuOnly` marks the two it runs on Ubuntu
  // only, which protocol-ci.yml therefore repeats on macOS and Windows.
  // `shimNonUbuntu` marks the one it runs on macOS and Windows only: Ubuntu's
  // copy is the instrumented run in rust-coverage.yml (called from ci.yml).
  const shimWorkspace: Record<string, string> = {
    'protocol:clippy':
      'cargo clippy --workspace --all-targets --all-features --locked -- -D warnings',
    'protocol:cargo-test':
      'cargo nextest run --workspace --all-targets --all-features --locked --retries 0',
    'protocol:cargo-test-doc': 'cargo test --doc --workspace --all-features --locked',
    'protocol:doc': 'cargo doc --no-deps --workspace --all-features --locked',
  };
  const shimUbuntuOnly = new Set(['protocol:cargo-test-doc', 'protocol:doc']);
  const shimNonUbuntu = new Set(['protocol:cargo-test']);

  const stepRunning = (job: string, command: string): string | undefined =>
    extractStepBlocks(job).find((step) => step.includes(`run: ${command}`));

  test.each([
    ['protocol:clippy', ['--all-targets', '--all-features', '--locked', '-D', 'warnings']],
    ['protocol:doc', ['--no-deps', '--all-features', '--locked']],
    [
      'protocol:feature-powerset',
      ['--feature-powerset', '--all-targets', '--locked', '-D', 'warnings'],
    ],
    ['protocol:cargo-test', ['--all-targets', '--all-features', '--locked']],
    ['protocol:cargo-test-doc', ['--doc', '--all-features', '--locked']],
  ])('%s validates the protocol package without dropping its coverage', (label, flags) => {
    const tasks = [
      ...protocolCheckTasks(['--rs-only'], INSTALLED),
      ...protocolTestTasks(['--rs-only'], [], INSTALLED),
    ];
    const task = tasks.find((entry) => entry.label === label);
    expect(task, label).toBeDefined();
    const command = task?.cmd ?? [];
    const packageIndex = command.indexOf('-p');
    expect(packageIndex, `${label}: missing package selection`).toBeGreaterThan(0);
    expect(command[packageIndex + 1]).toBe('mango-protocol');
    for (const flag of flags) expect(command, label).toContain(flag);
    if (label === 'protocol:doc') expect(task?.env).toEqual({ RUSTDOCFLAGS: '-D warnings' });

    const scoped = command.join(' ');
    const protocolRust = extractJobBlock(readText('.github/workflows/protocol-ci.yml'), 'rust');
    const protocolStep = stepRunning(protocolRust, scoped);
    const shimCommand = shimWorkspace[label];
    if (!shimCommand) {
      // Nothing in cargo-shim runs the feature powerset: protocol-ci owns it.
      expect(protocolStep, `${label}: expected protocol-ci to run "${scoped}"`).toBeDefined();
      return;
    }

    const shimJob = extractJobBlock(readText('.github/workflows/cargo-shim.yml'), 'workspace');
    const shimStep = stepRunning(shimJob, shimCommand);
    expect(
      shimStep,
      `${label}: expected cargo-shim workspace to run "${shimCommand}"`
    ).toBeDefined();
    if (shimNonUbuntu.has(label)) {
      expect(shimStep, `${label}: expected cargo-shim to leave Ubuntu to rust-coverage`).toContain(
        "!cancelled() && matrix.os != 'ubuntu-latest'"
      );
      expect(
        readText('.github/workflows/rust-coverage.yml'),
        `${label}: expected rust-coverage to run the Ubuntu copy instrumented`
      ).toContain(
        `cargo llvm-cov --no-report ${shimCommand.replace('cargo nextest run ', '').replace(' --retries 0', '')}`
      );
      expect(
        protocolStep,
        `${label}: "${scoped}" duplicates cargo-shim; expected it only in cargo-shim`
      ).toBeUndefined();
      return;
    }
    if (!shimUbuntuOnly.has(label)) {
      expect(shimStep, `${label}: expected cargo-shim to run it on every OS`).not.toContain(
        'matrix.os'
      );
      expect(
        protocolStep,
        `${label}: "${scoped}" duplicates cargo-shim; expected it only in cargo-shim`
      ).toBeUndefined();
      return;
    }
    expect(shimStep).toContain("!cancelled() && matrix.os == 'ubuntu-latest'");
    expect(protocolStep, `${label}: expected protocol-ci to keep macOS and Windows`).toContain(
      "!cancelled() && steps.tooling.outcome == 'success' && matrix.os != 'ubuntu-latest'"
    );
  });

  test('protocol-ci leaves fmt to cargo-shim, which runs it on Ubuntu', () => {
    const protocolRust = extractJobBlock(readText('.github/workflows/protocol-ci.yml'), 'rust');
    expect(stepRunning(protocolRust, 'cargo fmt --all -- --check')).toBeUndefined();
    const shimJob = extractJobBlock(readText('.github/workflows/cargo-shim.yml'), 'workspace');
    expect(stepRunning(shimJob, 'cargo fmt --all -- --check')).toBeDefined();
  });

  test('protocol scoping preserves workspace coverage', () => {
    const protocol = readText('.github/workflows/protocol-ci.yml');
    expect(extractJobBlock(protocol, 'rust')).toContain('RUSTDOCFLAGS: -D warnings');
    // The minimum-Rust check moved to cargo-shim, which runs it for every Rust
    // path (the protocol crate's included) rather than only for protocol paths.
    expect(
      extractJobBlock(protocol, 'msrv'),
      'protocol-ci must not own a second minimum-Rust job; cargo-shim workspace covers the crate'
    ).toBe('');
    const gate = extractJobBlock(protocol, 'gate-unique');
    expect(gate, 'protocol-ci Gate still waits on the removed msrv job').not.toMatch(/\bmsrv\b/);
    expect(extractJobBlock(readText('.github/workflows/cargo-shim.yml'), 'workspace')).toContain(
      'cargo clippy --workspace --all-targets --all-features --locked -- -D warnings'
    );
    expect(extractJobBlock(protocol, 'interop')).toContain(
      'cargo build --locked --example conformance_peer --features testing,websocket,spawn'
    );

    const workspace = extractJobBlock(readText('.github/workflows/cargo-shim.yml'), 'workspace');
    expect(workspace).toContain(LANE_SET_OS_MATRIX);
    expect(workspace).toContain("if: needs.changes.outputs.rust == 'true'");
  });
});

describe('the protocol tree at the repository root', () => {
  test('every stable crate inherits the baseline selected by the development toolchain', () => {
    const { workspace } = Bun.TOML.parse(readText('Cargo.toml')) as {
      workspace: { members: string[]; package: { 'rust-version': string } };
    };
    const { toolchain } = Bun.TOML.parse(readText('rust-toolchain.toml')) as {
      toolchain: { channel: string };
    };
    const floor = workspace.package['rust-version'];
    expect(floor, 'intentional Rust support baseline').toBe('1.100.0');
    expect(toolchain.channel, 'development compiler must prove the declared minimum').toBe(floor);
    for (const member of workspace.members) {
      const { package: metadata } = Bun.TOML.parse(readText(`${member}/Cargo.toml`)) as {
        package: { 'rust-version': { workspace?: boolean } };
      };
      expect(metadata['rust-version'], `${member} must inherit the shared Rust minimum`).toEqual({
        workspace: true,
      });
    }
  });

  test('every stable crate fails its build on an unused dependency', () => {
    // Cargo only warns about an unused dependency by default, and `-D warnings`
    // reaches rustc and clippy, not Cargo. The deny lives in the workspace
    // table, so it holds only for members that inherit `[lints]`.
    const { workspace } = Bun.TOML.parse(readText('Cargo.toml')) as {
      workspace: { members: string[]; lints: { cargo?: Record<string, string> } };
    };
    expect(
      workspace.lints.cargo?.unused_dependencies,
      'expected [workspace.lints.cargo] unused_dependencies = "deny"'
    ).toBe('deny');
    for (const member of workspace.members) {
      const { lints } = Bun.TOML.parse(readText(`${member}/Cargo.toml`)) as {
        lints?: { workspace?: boolean };
      };
      expect(lints, `${member} must inherit the workspace lint table`).toEqual({
        workspace: true,
      });
    }
  });

  test('no workspace member opts the release profile into panic = "abort"', () => {
    // `mangostudio_runtime_core::panic::catch_panics` is a redaction control that
    // silently becomes a no-op the moment any crate's release profile sets
    // `panic = "abort"` — `catch_unwind` cannot catch an abort. Nothing sets
    // it today; this pins that fact instead of relying on it staying true by
    // absence of a reason to add one. Checks every workspace member's own
    // manifest, not just the root: `[profile.*]` overrides in a *member*
    // manifest are ignored by Cargo inside the workspace (profiles are
    // workspace-wide, resolved from the root only), but they apply when that
    // member is built as a root. The published launcher declares one for
    // `cargo install` (`launcher-release-profile.unit.test.ts` keeps it equal
    // to the root's), so any member's profile must hold the same guarantee.
    const manifestPaths = [
      'Cargo.toml',
      'crates/mango-protocol/Cargo.toml',
      'crates/mangostudio-launcher/Cargo.toml',
      'crates/mangostudio-runtime/Cargo.toml',
      'crates/mangostudio-runtime-core/Cargo.toml',
      'crates/mangostudio-runtime-cold/Cargo.toml',
      'crates/mangostudio-runtime-contract/Cargo.toml',
    ];
    for (const manifestPath of manifestPaths) {
      expect(readText(manifestPath)).not.toMatch(/panic\s*=\s*"abort"/);
    }
  });

  test('the cargo workspace owns the launcher and excludes only the fuzz workspace', () => {
    // A package nested under a workspace root that is neither a member nor
    // excluded makes cargo refuse to build it outright.
    //
    // Every crate under `crates/` must be listed here individually: this
    // test only proves each named member is present, so a new crate added
    // to the workspace without a matching line here would still pass —
    // add it the same commit the crate lands in.
    const manifest = readText('Cargo.toml');
    expect(manifest).toContain('"crates/mango-protocol"');
    expect(manifest).toContain('"crates/mangostudio-launcher"');
    expect(manifest).toContain('"crates/mangostudio-runtime"');
    expect(manifest).toContain('"crates/mangostudio-runtime-core"');
    expect(manifest).toContain('"crates/mangostudio-runtime-cold"');
    expect(manifest).toContain('"crates/mangostudio-runtime-contract"');
    expect(manifest).toContain('exclude = ["crates/mango-protocol/fuzz"]');
    expect(manifest).not.toContain('packages/cargo-shim');
  });

  test('the launcher shares Rust build policy while keeping the application version', () => {
    const manifest = readText('crates/mangostudio-launcher/Cargo.toml');

    expect(manifest).toContain('version = "0.1.1"');
    expect(manifest).not.toMatch(/^version\.workspace = true$/m);
    expect(manifest).toContain('edition.workspace = true');
    expect(manifest).toContain('rust-version.workspace = true');
    expect(manifest).toContain('[lints]\nworkspace = true');
  });

  test('the protocol package resolves from source and publishes from a build', () => {
    const manifest = JSON.parse(readText('packages/protocol/package.json')) as {
      exports: Record<string, string>;
      publishConfig: { exports: Record<string, unknown> };
      files: string[];
    };
    // Nothing in the Turbo graph builds dist/ before a typecheck or a test lane
    // (`typecheck` is dependsOn ["transit"], the test lanes declare none), so
    // a dist-pointing workspace link is unresolvable on a clean checkout.
    for (const [subpath, target] of Object.entries(manifest.exports)) {
      if (subpath === './package.json') continue;
      expect(target, subpath).toStartWith('./src/');
      expect(existsSync(join(ROOT_DIR, 'packages/protocol', target)), target).toBe(true);
    }
    // …while the tarball keeps shipping built output.
    expect(Object.keys(manifest.publishConfig.exports)).toContain('.');
    expect(manifest.files).toContain('dist');
  });

  test('every application manifest takes the protocol from the workspace', () => {
    // A registry range here would resolve the published tarball instead of the
    // sibling directory, so a wire change would not reach its consumers until
    // it was released.
    for (const file of ['package.json', 'apps/api/package.json', 'apps/shared/package.json']) {
      expect(readText(file), file).toContain('"@mangostudio/protocol": "workspace:*"');
    }
  });

  test('a protocol-only change still earns a classification label', () => {
    // The gate fails a pull request with no area:/type: label, and none of the
    // protocol directories match any other glob.
    const labeler = readText('.github/labeler.yml');
    for (const glob of [
      'spec/**',
      'packages/protocol/**',
      'crates/mango-protocol/**',
      'scripts/protocol/**',
    ]) {
      expect(labeler, glob).toContain(`- "${glob}"`);
    }
    expect(labeler).not.toContain('- "crates/**"');
  });
});

describe('the CI path filter reads the same list as everything else', () => {
  const workflow = readText('.github/workflows/protocol-ci.yml');

  test('the detector calls the canonical classifier over collected NUL paths', () => {
    const changes = extractJobBlock(workflow, 'changes');
    expect(changes).toContain('bun ./scripts/ci/protocol-lanes.ts relevance');
    expect(changes).not.toContain('relevant=');
    expect(changes).not.toContain('grep -Eq');
    expect(readText('scripts/ci/protocol-lanes.ts')).toContain(
      'needsCompiledProtocolValidation(readChangedPaths(file))'
    );
  });

  test('the push trigger mirrors the complete canonical path set', () => {
    const paths = [...extractOnBlock(workflow).matchAll(/^ {6}- "([^"]+)"$/gm)].map(
      (match) => match[1]
    );
    expect(paths).toEqual([
      ...PROTOCOL_PATHS.map((prefix) => `${prefix}**`),
      ...PROTOCOL_TRIGGER_FILES,
    ]);
  });

  test.each([...PROTOCOL_PATHS, ...PROTOCOL_TRIGGER_FILES])(
    'the changes job claims %s',
    (entry) => {
      // Failing open here is silent: no lane runs, the Gate accepts the skip, and
      // the pull request goes green with the Rust half never compiled.
      const probe = entry.endsWith('/') ? `${entry}some/file.rs` : entry;
      expect(
        needsCompiledProtocolValidation([probe]),
        `${probe} must select compiled validation`
      ).toBe(true);
    }
  );

  test.each([...PROTOCOL_PATHS])('the push trigger is filtered on %s', (prefix) => {
    expect(workflow, prefix).toContain(`      - "${prefix}**"`);
  });

  test.each([...PROTOCOL_TRIGGER_FILES])('the push trigger is filtered on %s', (file) => {
    expect(workflow, file).toContain(`      - "${file}"`);
  });

  test('the workflow files itself, so editing the filter reruns the lanes', () => {
    expect(needsCompiledProtocolValidation(['.github/workflows/protocol-ci.yml'])).toBe(true);
  });

  test('the module defining the path set files itself too', () => {
    // Otherwise the detector judges an edit to its own rules by the rules that
    // edit replaced: a pull request narrowing PROTOCOL_PATHS would skip every
    // lane, and the Gate would accept the skip it just authorised.
    expect(needsCompiledProtocolValidation(['scripts/lib/protocol.ts'])).toBe(true);
    expect(touchesProtocolSurface(['scripts/lib/protocol.ts'])).toBe(true);
  });

  test('a change outside the protocol does not trigger the lanes', () => {
    for (const file of ['apps/api/src/index.ts', 'packages/cli/bin/mangostudio.js', 'README.md']) {
      expect(needsCompiledProtocolValidation([file]), file).toBe(false);
    }
  });
});

describe('PROTOCOL_IMPORT_TIP', () => {
  const run = (args: string[]): { ok: boolean; out: string } => {
    const proc = Bun.spawnSync(['git', ...args], { cwd: ROOT_DIR, stdout: 'pipe', stderr: 'pipe' });
    return { ok: proc.exitCode === 0, out: proc.stdout.toString().trim() };
  };

  // The assertions below read history and tags, and a default checkout has
  // neither: `actions/checkout` fetches depth 1 with no tags, and even a plain
  // `git clone` of this repository comes back shallow (measured: 129 of 785
  // commits, `v0.1.1` unreachable). They run wherever the objects are present —
  // a developer's full clone, and any CI job checked out with `fetch-depth: 0` —
  // and are skipped, not silently passed, where they are not.
  const hasImportedHistory =
    run(['cat-file', '-e', `${PROTOCOL_IMPORT_TIP}^{commit}`]).ok &&
    run(['rev-parse', '--verify', 'protocol-v0.2.0^{commit}']).ok;

  test('is a full object name, since it is handed to git rev-list', () => {
    // An abbreviation resolves today and can grow ambiguous as history does.
    // Unconditional: this one is a property of the constant, not of the clone.
    expect(PROTOCOL_IMPORT_TIP).toMatch(/^[0-9a-f]{40}$/);
  });

  test.skipIf(!hasImportedHistory)('names a commit that exists', () => {
    expect(run(['rev-parse', '--verify', `${PROTOCOL_IMPORT_TIP}^{commit}`]).out).toBe(
      PROTOCOL_IMPORT_TIP
    );
  });

  test.skipIf(!hasImportedHistory)(
    'both protocol release tags are behind it, so the range excludes them',
    () => {
      // This is what makes `<tip>..HEAD` mean "everything this repository
      // committed": the imported history is entirely reachable from the tip.
      for (const tag of ['protocol-v0.1.0', 'protocol-v0.2.0']) {
        expect(run(['merge-base', '--is-ancestor', tag, PROTOCOL_IMPORT_TIP]).ok, tag).toBe(true);
      }
    }
  );

  test.skipIf(!hasImportedHistory)(
    'it is itself behind HEAD, so the range is not empty of the merge',
    () => {
      expect(run(['merge-base', '--is-ancestor', PROTOCOL_IMPORT_TIP, 'HEAD']).ok).toBe(true);
    }
  );
});

// The release workflow's `resolve` step is the only thing standing between a
// `workflow_dispatch` and the OIDC publish jobs: the operator picks the ref and
// the version independently there, and the `protocol-release` environment that
// is meant to be the second gate does not enforce a tag rule until someone
// provisions one (GitHub creates a named environment on first use with none).
// So the step is run here, as the shell actually runs it, rather than grepped.
describe('the release workflow binds a run to its tag', () => {
  const resolveScript = (): string => {
    const workflow = readText('.github/workflows/protocol-release.yml');
    const verify = extractJobBlock(workflow, 'verify');
    const step = extractStepBlocks(verify).find((block) => /^\s*-\s+id: resolve\b/m.test(block));
    expect(step, 'protocol-release.yml has no `id: resolve` step in the verify job').toBeDefined();
    const body = /\n\s+run: \|\n([\s\S]*?)(?=\n {6}- |$)/.exec(step as string)?.[1];
    expect(body, 'the resolve step has no `run: |` block').toBeDefined();
    // Every line of a block scalar carries the same indent; strip it so the
    // script runs the way the runner's shell receives it.
    return (body as string).replace(/^ {10}/gm, '');
  };

  const resolve = (env: {
    INPUT_VERSION?: string;
    REF_NAME: string;
    REF_TYPE: string;
  }): { exitCode: number | null; version: string | null; stderr: string } => {
    const outputFile = join(makeDir('protocol-resolve-'), 'GITHUB_OUTPUT');
    writeFileSync(outputFile, '');
    const proc = Bun.spawnSync({
      cmd: ['bash', '-c', resolveScript()],
      env: {
        PATH: process.env.PATH ?? '',
        GITHUB_OUTPUT: outputFile,
        INPUT_VERSION: '',
        ...env,
      },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const written = readFileSync(outputFile, 'utf8');
    return {
      exitCode: proc.exitCode,
      version: /^version=(.*)$/m.exec(written)?.[1] ?? null,
      stderr: proc.stdout.toString() + proc.stderr.toString(),
    };
  };

  test('a pushed tag resolves to the version it carries', () => {
    const pushed = resolve({ REF_NAME: 'protocol-v0.2.1', REF_TYPE: 'tag' });
    expect(pushed.exitCode).toBe(0);
    expect(pushed.version).toBe('0.2.1');
  });

  test('a dispatch from the matching tag is accepted', () => {
    const dispatched = resolve({
      INPUT_VERSION: '0.2.1',
      REF_NAME: 'protocol-v0.2.1',
      REF_TYPE: 'tag',
    });
    expect(dispatched.exitCode).toBe(0);
    expect(dispatched.version).toBe('0.2.1');
  });

  test('a dispatch from a branch is refused, whatever version it names', () => {
    // The manifests on a branch can agree with any version; nothing but the ref
    // says which tree is being published under the tag's name.
    const branch = resolve({ INPUT_VERSION: '0.2.1', REF_NAME: 'main', REF_TYPE: 'branch' });
    expect(branch.exitCode).not.toBe(0);
    expect(branch.version).toBeNull();
    expect(branch.stderr).toContain('expected the tag protocol-v0.2.1');
  });

  test('a dispatch from a tag that is not the version it names is refused', () => {
    const mismatched = resolve({
      INPUT_VERSION: '0.2.1',
      REF_NAME: 'protocol-v0.2.0',
      REF_TYPE: 'tag',
    });
    expect(mismatched.exitCode).not.toBe(0);
    expect(mismatched.version).toBeNull();
    expect(mismatched.stderr).toContain('expected the tag protocol-v0.2.1');
  });

  test('a version that is not semver-shaped is still refused first', () => {
    const injected = resolve({
      INPUT_VERSION: '0.2.1; rm -rf /',
      REF_NAME: 'protocol-v0.2.1',
      REF_TYPE: 'tag',
    });
    expect(injected.exitCode).not.toBe(0);
    expect(injected.stderr).toContain('not semver-shaped');
  });

  test('every credential-bearing job names the protected environment', () => {
    // `github-release` holds `contents: write`; leaving it outside the
    // environment left the release and its assets ungated once the deployment
    // rule exists.
    const workflow = readText('.github/workflows/protocol-release.yml');
    for (const job of ['npm', 'crate', 'github-release']) {
      expect(extractJobBlock(workflow, job), job).toContain('environment: protocol-release');
    }
  });
});

// A tag is not a gate. Creating `protocol-v*` is unrestricted — the `release
// tags` ruleset only makes one immutable once pushed — so any commit in the
// repository can carry one, including a commit that never opened a pull
// request. Reachability from `main` means the commit went through main's
// ruleset: a pull request, thread resolution, signed commits and the four
// required checks. Not an approving review — that ruleset sets
// `required_approving_review_count: 0`. This step is what ties a release to
// that gate, so it is run against real repositories rather than grepped.
describe('the release workflow refuses a tag that is not on main', () => {
  const ancestryScript = (): string => {
    const workflow = readText('.github/workflows/protocol-release.yml');
    const verify = extractJobBlock(workflow, 'verify');
    const step = extractStepBlocks(verify).find((block) => /^\s*-\s+id: ancestry\b/m.test(block));
    expect(step, 'protocol-release.yml has no `id: ancestry` step in the verify job').toBeDefined();
    const body = /\n\s+run: \|\n([\s\S]*?)(?=\n {6}- |$)/.exec(step as string)?.[1];
    expect(body, 'the ancestry step has no `run: |` block').toBeDefined();
    return (body as string).replace(/^ {10}/gm, '');
  };

  const git = (cwd: string, ...args: string[]): string => {
    const proc = Bun.spawnSync({
      cmd: ['git', ...args],
      cwd,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'T',
        GIT_AUTHOR_EMAIL: 't@example.com',
        GIT_COMMITTER_NAME: 'T',
        GIT_COMMITTER_EMAIL: 't@example.com',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_SYSTEM: '/dev/null',
      },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    if (proc.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${proc.stderr.toString()}`);
    return proc.stdout.toString().trim();
  };

  const commit = (repo: string, message: string): string => {
    writeFileSync(join(repo, `${message}.txt`), message);
    git(repo, 'add', '-A');
    git(repo, 'commit', '--no-gpg-sign', '-m', message);
    return git(repo, 'rev-parse', 'HEAD');
  };

  /**
   * A repository with two commits on main and one on a side branch that was
   * never merged — the shape of a tag cut from an unreviewed branch.
   */
  const scenario = (): { repo: string; first: string; head: string; side: string } => {
    const repo = makeDir('ancestry-');
    git(repo, 'init', '--initial-branch=main', '--quiet');
    const first = commit(repo, 'first');
    const head = commit(repo, 'second');
    git(repo, 'checkout', '--quiet', '-b', 'side', first);
    const side = commit(repo, 'unreviewed');
    git(repo, 'checkout', '--quiet', 'main');
    // `actions/checkout` leaves main as a remote-tracking ref, not a branch.
    git(repo, 'update-ref', 'refs/remotes/origin/main', head);
    return { repo, first, head, side };
  };

  const runAt = (repo: string, sha: string): { exitCode: number | null; output: string } => {
    git(repo, 'checkout', '--quiet', '--detach', sha);
    const proc = Bun.spawnSync({
      cmd: ['bash', '-c', ancestryScript()],
      cwd: repo,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    return { exitCode: proc.exitCode, output: proc.stdout.toString() + proc.stderr.toString() };
  };

  test('accepts the tip of main', () => {
    const { repo, head } = scenario();
    expect(runAt(repo, head).exitCode).toBe(0);
  });

  test('accepts an older commit that is still an ancestor of main', () => {
    // Tagging a commit main has since moved past is ordinary, not suspicious.
    const { repo, first } = scenario();
    expect(runAt(repo, first).exitCode).toBe(0);
  });

  test('refuses a commit on a branch that never merged', () => {
    const { repo, side } = scenario();
    const result = runAt(repo, side);
    expect(result.exitCode).not.toBe(0);
    expect(result.output).toContain('not an ancestor of origin/main');
  });

  test('refuses to pass when origin/main is missing rather than assuming', () => {
    // A depth-1 checkout has no origin/main. Without this branch `merge-base`
    // errors on an unknown revision and the step could be read as a pass.
    const { repo, head } = scenario();
    git(repo, 'update-ref', '-d', 'refs/remotes/origin/main');
    const result = runAt(repo, head);
    expect(result.exitCode).not.toBe(0);
    expect(result.output).toContain('fetch-depth: 0');
  });

  test('the verify checkout fetches the history the step needs', () => {
    // The guard is only as good as the ref it reads; a default depth-1 checkout
    // would make it fail closed on every release instead of only bad ones.
    const verify = extractJobBlock(readText('.github/workflows/protocol-release.yml'), 'verify');
    const checkout = extractStepBlocks(verify).find((block) => block.includes('actions/checkout@'));
    expect(checkout).toContain('fetch-depth: 0');
  });
});

// Release immutability is enabled on this repository, so a published release
// cannot be edited or deleted. A rerun after a partial failure therefore has
// exactly one recovery — skip — and the npm and crates.io jobs already work
// that way. This step is driven against a fake `gh` rather than grepped, so
// the skip and the flags are proved rather than asserted to be spelled.
describe('the release job is rerunnable under immutability', () => {
  const releaseScript = (): string => {
    const workflow = readText('.github/workflows/protocol-release.yml');
    const job = extractJobBlock(workflow, 'github-release');
    const step = extractStepBlocks(job).find((block) => /^\s*-\s+id: release\b/m.test(block));
    expect(step, 'protocol-release.yml has no `id: release` step').toBeDefined();
    const body = /\n\s+run: \|\n([\s\S]*?)(?=\n {6}- |$)/.exec(step as string)?.[1];
    expect(body, 'the release step has no `run: |` block').toBeDefined();
    return (body as string).replace(/^ {10}/gm, '');
  };

  /** What `gh release view` finds: nothing, a draft, or a published release with its assets. */
  type ReleaseState =
    'absent' | 'draft' | 'published' | 'published-missing-protocol' | 'published-missing-catalog';

  /** A workspace with the files the step copies, and a `gh` that records its argv. */
  const workspace = (state: ReleaseState): { dir: string; log: string; viewLog: string } => {
    const dir = makeDir('release-step-');
    mkdirSync(join(dir, 'spec', 'schema', '1'), { recursive: true });
    writeFileSync(join(dir, 'spec', 'schema', '1', 'protocol.json'), '{}');
    writeFileSync(join(dir, 'spec', 'schema', '1', 'catalog.json'), '{}');
    writeFileSync(join(dir, 'release-notes.md'), 'notes');

    const bin = join(dir, 'bin');
    const log = join(dir, 'gh.log');
    const viewLog = join(dir, 'gh-view.log');
    mkdirSync(bin, { recursive: true });
    const viewResponse =
      state === 'draft'
        ? { isDraft: true, assets: [] }
        : state === 'published'
          ? {
              isDraft: false,
              assets: [
                { name: 'mango-protocol-schema-1-protocol.json' },
                { name: 'mango-protocol-schema-1-catalog.json' },
              ],
            }
          : state === 'published-missing-protocol'
            ? { isDraft: false, assets: [{ name: 'mango-protocol-schema-1-catalog.json' }] }
            : { isDraft: false, assets: [{ name: 'mango-protocol-schema-1-protocol.json' }] };
    // `gh release view` returns GitHub's JSON and runs the exact jq expression
    // the workflow supplied. That keeps the test on the asset classifier rather
    // than a synthetic state label.
    const viewBranch =
      state === 'absent'
        ? '  exit 1'
        : `  printf '%s\\n' "$*" >> ${JSON.stringify(viewLog)}
  json_fields=""
  jq_filter=""
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --json) json_fields="$2"; shift 2 ;;
      --jq) jq_filter="$2"; shift 2 ;;
      *) shift ;;
    esac
  done
  [ "$json_fields" = "isDraft,assets" ] && [ -n "$jq_filter" ] || exit 2
  printf '%s\\n' '${JSON.stringify(viewResponse)}' | jq -r "$jq_filter"
  exit $?`;
    writeFileSync(
      join(bin, 'gh'),
      `#!/bin/sh
if [ "$1" = "release" ] && [ "$2" = "view" ]; then
${viewBranch}
fi
printf '%s\\n' "$*" >> ${JSON.stringify(log)}
exit 0
`,
      { mode: 0o755 }
    );
    return { dir, log, viewLog };
  };

  const run = (
    state: ReleaseState,
    prerelease: string
  ): { exitCode: number | null; stdout: string; ghCalls: string; ghViewCalls: string } => {
    const { dir, log, viewLog } = workspace(state);
    const proc = Bun.spawnSync({
      cmd: ['bash', '-c', releaseScript()],
      cwd: dir,
      env: {
        PATH: `${join(dir, 'bin')}:${process.env.PATH ?? ''}`,
        GH_TOKEN: 'fake',
        VERSION: '0.2.1',
        PRERELEASE: prerelease,
      },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    return {
      exitCode: proc.exitCode,
      stdout: proc.stdout.toString() + proc.stderr.toString(),
      ghCalls: existsSync(log) ? readFileSync(log, 'utf8') : '',
      ghViewCalls: existsSync(viewLog) ? readFileSync(viewLog, 'utf8') : '',
    };
  };

  test.each(['false', 'true'])(
    'creates an absent release with prerelease=%s, verifying its tag',
    (prerelease) => {
      const result = run('absent', prerelease);
      expect(result.exitCode, result.stdout).toBe(0);
      expect(result.ghCalls).toContain('release create protocol-v0.2.1');
      // Without --verify-tag, gh invents a tag from the default branch — an
      // immutable release against a commit nobody chose.
      expect(result.ghCalls).toContain('--verify-tag');
      expect(result.ghCalls).toContain('mango-protocol-schema-1-protocol.json');
      expect(result.ghCalls).toContain('mango-protocol-schema-1-catalog.json');
      expect(result.ghCalls).toContain('--latest=false');
      expect(result.ghCalls.includes('--prerelease')).toBe(prerelease === 'true');
    }
  );

  test('skips instead of failing when the release is already published', () => {
    // The whole point: an immutable release cannot be replaced, so a rerun of
    // a partially failed release must not die here.
    const result = run('published', 'false');
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('already published with the required schema assets; skipping');
    expect(result.ghCalls).toBe('');
  });

  test.each(['published-missing-protocol', 'published-missing-catalog'] as const)(
    'refuses a published release missing %s',
    (state) => {
      const result = run(state, 'false');
      expect(result.exitCode).not.toBe(0);
      expect(result.stdout).toContain(
        'published release for protocol-v0.2.1 is missing required schema assets'
      );
      expect(result.ghCalls).toBe('');
      expect(result.ghViewCalls).toContain('--json isDraft,assets');
    }
  );

  test('refuses a leftover draft rather than reporting success over it', () => {
    // `gh release create` with assets is draft, upload, publish. A failure
    // after the first leaves a draft that `gh release view` reports just as
    // happily as a published release — skipping on mere existence would exit 0
    // with nothing published and every rerun would keep saying it was fine.
    const result = run('draft', 'false');
    expect(result.exitCode).not.toBe(0);
    expect(result.stdout).toContain('draft release');
    expect(result.stdout).toContain('gh release delete');
    expect(result.ghCalls).toBe('');
  });

  test('marks a pre-release version as one', () => {
    expect(run('absent', 'true').ghCalls).toContain('--prerelease');
  });
});

describe('the fuzz workspace lockfile', () => {
  // The fuzz crate is excluded from the root workspace and keeps its own Cargo.lock, so a change
  // to crates/mango-protocol/Cargo.toml (a dependency or its requirement) or to the workspace
  // version leaves it stale in a pull request that never touches fuzz/. `cargo fuzz` cannot
  // refuse that itself, so the gates below have to.

  test.each(['serde_json', 'tokio'])(
    'keeps the fuzz requirement for %s aligned with the protocol crate',
    (dependency) => {
      type CargoDependency = string | { version?: string; workspace?: boolean };
      type CargoDependencies = Record<string, CargoDependency>;

      const protocolPath = 'crates/mango-protocol/Cargo.toml';
      const fuzzPath = 'crates/mango-protocol/fuzz/Cargo.toml';
      const protocol = Bun.TOML.parse(readText(protocolPath)) as {
        dependencies: CargoDependencies;
      };
      const fuzz = Bun.TOML.parse(readText(fuzzPath)) as {
        dependencies: CargoDependencies;
      };
      const { workspace } = Bun.TOML.parse(readText('Cargo.toml')) as {
        workspace: { dependencies: CargoDependencies };
      };
      const protocolEntry = protocol.dependencies[dependency];
      const protocolDependency =
        typeof protocolEntry === 'object' && protocolEntry.workspace
          ? workspace.dependencies[dependency]
          : protocolEntry;
      const fuzzDependency = fuzz.dependencies[dependency];
      const expected =
        typeof protocolDependency === 'string' ? protocolDependency : protocolDependency?.version;
      const received =
        typeof fuzzDependency === 'string' ? fuzzDependency : fuzzDependency?.version;

      expect(
        expected,
        `${protocolPath}: expected a Cargo requirement for ${dependency} | received: ${expected}`
      ).toBeString();
      expect(
        received,
        `${fuzzPath}: expected ${dependency} requirement ${expected} | received: ${received}`
      ).toBe(expected);
    }
  );

  test('cargo-shim resolves the fuzz workspace with --locked, not --no-deps', () => {
    // `--no-deps` skips the resolve, so it passes on a stale lock.
    const job = extractJobBlock(readText('.github/workflows/cargo-shim.yml'), 'workspace');
    const command = /run: (cargo metadata .*fuzz\/Cargo\.toml.*)/.exec(job)?.[1];
    expect(command, 'the Ubuntu workspace job has no `cargo metadata` step').toBeDefined();
    expect(command, '--no-deps skips the resolve, so a stale lock passes').not.toContain(
      '--no-deps'
    );
    expect(command).toContain('--locked');
    expect(command).toContain('--all-features');
  });

  test('protocol-fuzz refuses a stale lock before cargo-fuzz can rewrite it', () => {
    // `cargo fuzz` has no `--locked`, so the guard is a `cargo metadata --locked`
    // step that has to run before the fuzz step.
    const steps = extractStepBlocks(
      extractJobBlock(readText('.github/workflows/protocol-fuzz.yml'), 'fuzz')
    );
    const guard = steps.findIndex((step) =>
      /cargo \+"\$FUZZ_NIGHTLY" metadata .*--locked/.test(step)
    );
    const fuzz = steps.findIndex((step) => step.includes('cargo +"$FUZZ_NIGHTLY" fuzz run'));
    expect(
      guard,
      'no `cargo +"$FUZZ_NIGHTLY" metadata --locked` step in protocol-fuzz.yml'
    ).toBeGreaterThan(-1);
    expect(guard, 'the --locked guard must precede the `cargo fuzz run` step').toBeLessThan(fuzz);
    expect(steps[guard]).toContain('--all-features');
  });

  test('protocol-fuzz pins the glibc target instead of the cargo-fuzz build triple', () => {
    // cargo-fuzz defaults `--target` to the triple it was compiled for, and the only prebuilt
    // Linux binary install-action can fetch is x86_64-unknown-linux-musl. Without the pin every
    // target builds for musl, where the sanitizer refuses a static libc and no `std` is installed.
    const steps = extractStepBlocks(
      extractJobBlock(readText('.github/workflows/protocol-fuzz.yml'), 'fuzz')
    );
    const fuzz = steps.find((step) => step.includes('cargo +"$FUZZ_NIGHTLY" fuzz run'));
    expect(fuzz, 'no `cargo +"$FUZZ_NIGHTLY" fuzz run` step in protocol-fuzz.yml').toBeDefined();
    expect(
      fuzz,
      'expected `cargo +"$FUZZ_NIGHTLY" fuzz run --target x86_64-unknown-linux-gnu` | received no --target pin'
    ).toMatch(/cargo \+"\$FUZZ_NIGHTLY" fuzz run\s+--target x86_64-unknown-linux-gnu\b/);
  });

  test('release-prepare refreshes the fuzz lock along with the root one', () => {
    // The fuzz lock records mango-protocol's version, so a bump that only runs
    // `cargo update -w` at the root leaves `cargo metadata --locked` failing on it.
    const script = readText('scripts/protocol/release-prepare.ts');
    expect(script, 'release-prepare.ts never updates the fuzz workspace lock').toMatch(
      /'--manifest-path',\s*FUZZ_MANIFEST/
    );
    expect(script).toContain("'crates/mango-protocol/fuzz/Cargo.toml'");
  });
});

// A floating `nightly` changes `rustc -vV` every day, and Swatinem/rust-cache hashes that into its key
// for every installed toolchain: the fuzz cache then misses on every run and each job rebuilds the
// dependencies under sanitizer instrumentation. One dated pin keeps the key stable.
const FUZZ_PIN_VARIABLE = 'FUZZ_NIGHTLY';
const FUZZ_PIN_SHAPE = /^nightly-\d{4}-\d{2}-\d{2}$/;
// Where a toolchain is chosen: `cargo +X`, `rustup toolchain install|default|run X`,
// `rustup override set X`, `RUSTUP_TOOLCHAIN=X`, or a `toolchain: X` action input.
const TOOLCHAIN_SELECTOR =
  /(?:\bcargo\s+\+|\brustup\s+(?:toolchain\s+install|default|override\s+set|run)\s+|\bRUSTUP_TOOLCHAIN[=:]\s*|^\s*(?:-\s+)?toolchain:\s*)(\S+)/;
const PIN_REFERENCE = new RegExp(`^"?\\$\\{?${FUZZ_PIN_VARIABLE}\\}?"?$`);
const BARE_NIGHTLY = /(?<![\w-])nightly(?![\w-])/;

/**
 * Report every toolchain choice in a workflow that is not the pinned variable, as
 * `line N: <what was received>`. Comment lines are skipped.
 * @example unpinnedToolchains('run: cargo +nightly fuzz build'); // ['line 1: ...']
 */
function unpinnedToolchains(workflow: string): string[] {
  const found: string[] = [];
  workflow.split('\n').forEach((raw, index) => {
    const line = raw.replace(/(^|\s)#.*$/, '');
    const selected = TOOLCHAIN_SELECTOR.exec(line)?.[1];
    if (selected !== undefined && !PIN_REFERENCE.test(selected)) {
      found.push(`line ${index + 1}: toolchain ${selected} in \`${line.trim()}\``);
    } else if (selected === undefined && BARE_NIGHTLY.test(line)) {
      found.push(`line ${index + 1}: bare nightly in \`${line.trim()}\``);
    }
  });
  return found;
}

describe('unpinnedToolchains', () => {
  test.each([
    ['rustup install', 'run: rustup toolchain install nightly --profile minimal'],
    ['cargo selector', '        run: cargo +nightly metadata --locked'],
    ['a literal date repeated outside the variable', 'cargo +nightly-2026-11-14 fuzz run x'],
    ['an env override', 'RUSTUP_TOOLCHAIN=nightly cargo fuzz run x'],
    ['an action input', '        toolchain: nightly'],
    ['a stable channel', 'rustup default stable'],
  ])('flags %s', (_label, text) => {
    expect(
      unpinnedToolchains(text),
      `expected an unpinned toolchain | received: ${text}`
    ).toHaveLength(1);
  });

  test.each([
    'rustup toolchain install "$FUZZ_NIGHTLY" --profile minimal',
    'cargo +"$FUZZ_NIGHTLY" fuzz run x',
    'cargo +$FUZZ_NIGHTLY metadata --locked',
    '  FUZZ_NIGHTLY: nightly-2026-11-14',
    '# cargo +nightly in a comment',
    'cargo fuzz run x # nightly',
    'cargo build --locked',
  ])('accepts %s', (text) => {
    expect(unpinnedToolchains(text)).toEqual([]);
  });

  test('names the line of each offender', () => {
    expect(unpinnedToolchains('a\ncargo +nightly check')).toEqual([
      'line 2: toolchain nightly in `cargo +nightly check`',
    ]);
  });
});

describe('protocol-fuzz pins its nightly toolchain', () => {
  const workflow = readText('.github/workflows/protocol-fuzz.yml');

  test('one workflow-level variable holds a dated nightly', () => {
    const parsed = Bun.YAML.parse(workflow) as { env?: Record<string, unknown> };
    const received = parsed.env?.[FUZZ_PIN_VARIABLE];
    expect(
      FUZZ_PIN_SHAPE.test(String(received)),
      `protocol-fuzz.yml env.${FUZZ_PIN_VARIABLE}: expected nightly-YYYY-MM-DD | received: ${String(received)}`
    ).toBe(true);
  });

  test('installs the pin and selects only the pin', () => {
    const install = `rustup toolchain install "$${FUZZ_PIN_VARIABLE}"`;
    expect(
      workflow.includes(install),
      `protocol-fuzz.yml: expected \`${install}\` | received no install of the pin`
    ).toBe(true);
    expect(
      unpinnedToolchains(workflow),
      `protocol-fuzz.yml: expected every toolchain choice to be "$${FUZZ_PIN_VARIABLE}"`
    ).toEqual([]);
  });
});

describe('Protocol CI avoids duplicate and advisory work in its mandatory path', () => {
  test('TypeScript check is retained only for standalone dispatch', () => {
    const steps = extractStepBlocks(
      extractJobBlock(readText('.github/workflows/protocol-ci.yml'), 'typescript')
    );
    const check = steps.find((step) => step.includes('run: bun run protocol:check --ts-only'));
    expect(check).toContain("github.event_name == 'workflow_dispatch'");
    for (const command of [
      'bun run protocol:test --ts-only',
      'bun ./scripts/protocol/verify-package.ts',
    ]) {
      expect(steps.find((step) => step.includes(command))).not.toContain(
        "github.event_name == 'workflow_dispatch'"
      );
    }
  });

  test('semver setup and diagnostics are advisory without delaying mandatory gates', () => {
    const workflow = readText('.github/workflows/protocol-ci.yml');
    const advisory = extractJobBlock(workflow, 'semver-checks');
    expect(advisory).toMatch(/^ {4}continue-on-error: true$/m);
    expect(advisory).toContain("if: needs.changes.outputs.protocol == 'true'");
    expect(advisory).toContain('cargo semver-checks check-release --all-features');
    for (const gate of ['gate', 'gate-unique']) {
      expect(extractJobBlock(workflow, gate)).not.toContain('semver-checks');
    }
  });
});

describe('compiled protocol relevance', () => {
  test('the prose allowlist matches the classified Markdown guides on disk', () => {
    const guides = readdirSync(join(ROOT_DIR, 'docs/protocol'))
      .filter((name) => name.endsWith('.md'))
      .map((name) => `docs/protocol/${name}`);
    expect([...PROTOCOL_PROSE_GUIDES].sort()).toEqual(guides.sort());
  });

  test.each([
    'README.md',
    'adopt-rust.md',
    'adopt-typescript.md',
    'build-a-contract.md',
    'conformance.md',
    'releasing.md',
    'versioning.md',
  ])('prose guide %s retains ownership without compiled lanes', (name) => {
    const file = `docs/protocol/${name}`;
    expect(touchesProtocolSurface([file])).toBe(true);
    expect(needsCompiledProtocolValidation([file])).toBe(false);
    expect(needsCompiledProtocolValidation([file, 'spec/versioning.md'])).toBe(true);
  });
  test.each([
    'docs/protocol/new-guide.md',
    'docs/protocol/AGENTS.md',
    'docs/protocol/example.ts',
    'docs/protocol/fixtures/example.json',
    'spec/versioning.md',
    'packages/protocol/README.md',
  ])('unknown or functional path %s keeps compilation', (file) => {
    expect(needsCompiledProtocolValidation([file])).toBe(true);
  });
  test('unrelated and empty paths remain irrelevant', () => {
    expect(needsCompiledProtocolValidation(['apps/frontend/src/main.tsx'])).toBe(false);
    expect(needsCompiledProtocolValidation([])).toBe(false);
  });
});
