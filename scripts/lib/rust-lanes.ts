// The single manifest for `.github/workflows/cargo-shim.yml`'s conditional
// lanes: which changed paths make the Rust workspace lanes relevant, which
// make the real-binary qualification lane relevant, and which api test files
// that lane runs. The workflow's push filter, its `changes` job, its test
// steps, and `scripts/tests/rust-lanes.unit.test.ts` all read from here, so
// no second hand-maintained list can drift from it.
//
// Dependency-free (Bun and Node built-ins only): the `changes` and
// qualification jobs run it without `bun install`.

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';

import { validateChangedPaths } from './changed-paths';
import { toPosixPath } from './script-guards';

/**
 * Paths whose change makes the Rust workspace lanes (fmt, clippy, tests,
 * baseline checks, musl clippy, fuzz metadata, fixture freshness) relevant: the cargo
 * workspace itself, and the TypeScript halves of the shapes it reads and
 * writes (the generated runtime contract, runtime-home slot shapes and the
 * schemas they import, and the library readers the runtime answers for), and
 * every file a crate reads from outside `crates/`: the protocol spec and
 * fixtures its tests and doctests `include_str!`, the launcher's checksum
 * sample, and the TypeScript conformance suite its drift test compares with.
 * `rust-lanes.unit.test.ts` scans the crates and fails when one such input is
 * missing here, unless it names another test that guards the same direction
 * (the English catalog, which changes far too often to run the Rust lanes).
 * GitHub `paths` glob syntax.
 */
export const RUST_WORKSPACE_PATHS = [
  'crates/**',
  'apps/shared/src/runtime-contract/**',
  'apps/shared/src/runtime-home/**',
  'apps/shared/src/external-agents/**',
  'apps/shared/src/schema-helpers.ts',
  'apps/shared/src/environments/toolchain-schemas.ts',
  'apps/shared/src/library/**',
  'apps/shared/src/markdown/**',
  // The runtime's close-bound test reads the hub's capacity-retry window from this file.
  'apps/api/src/modules/external-agents/application/external-session-manager.ts',
  // ... and the per-target sign-in command it compares with the SDK's profile.
  'apps/api/src/modules/external-agents/domain/adapter-descriptors.ts',
  'spec/**',
  'scripts/tests/support/SHA256SUMS.sample',
  'packages/protocol/src/testing/conformance.ts',
  'Cargo.toml',
  'Cargo.lock',
  'deny.toml',
  'rustfmt.toml',
  'rust-toolchain.toml',
  '.cargo/config.toml',
  // nextest reads it: it groups the Windows PowerShell fixtures into one serial slot.
  '.config/nextest.toml',
  '.github/workflows/cargo-shim.yml',
  '.github/workflows/rust-coverage.yml',
  '.github/actions/setup-zigbuild/**',
  // Every Rust job restores its cargo cache through this composite.
  '.github/actions/rust-cache/**',
  // The nextest parity step in the workspace job runs this script.
  'scripts/bench/rust-test-inventory.ts',
  // Changes to detection itself must exercise the lanes it selects.
  'scripts/lib/rust-lanes.ts',
  'scripts/ci/rust-lanes.ts',
  // rust-lanes.ts imports it, so a change to it changes lane detection.
  'scripts/lib/script-guards.ts',
  'scripts/lib/changed-paths.ts',
  'scripts/ci/changed-paths.ts',
  'scripts/lib/ci-lanes.ts',
] as const;

/**
 * Paths whose change makes `real-binary-qualification` relevant: everything
 * that feeds the Rust workspace, plus the whole hub and shared tree. Every
 * hub module can reach the runtime (Local is the Rust binary), so the lane
 * does not guess which ones do; a frontend- or docs-only change still skips.
 */
export const QUALIFICATION_PATHS = [
  ...RUST_WORKSPACE_PATHS,
  'apps/api/**',
  'apps/shared/**',
  'package.json',
  'bun.lock',
  '.bun-version',
  'patches/**',
  // The hub's runtime client speaks the TypeScript protocol package, so a
  // protocol-only change still has to meet the real binary.
  'packages/protocol/**',
  // The lane's Windows job calls it before the suites.
  '.github/actions/quiet-windows/**',
] as const;

/** The api workspace, relative to the repository root. */
export const API_DIR = 'apps/api';

/**
 * The resolver every Rust-backed api test reaches, directly or through a
 * support module: a test file whose relative-import closure contains it
 * spawns or dials the real `mangostudio-runtime` binary.
 */
export const RUST_BINARY_RESOLVER = 'apps/api/tests/support/rust-runtime-binary.ts';

/**
 * Rust-backed test files discovery must leave out, each opt-in by design and
 * never meant for CI. Paths are relative to `apps/api`; the unit test fails
 * if an entry stops existing or stops being discovered, so this cannot rot.
 */
export const OPT_IN_TESTS = [
  // Reaches real, signed-in vendor accounts; runs only when
  // MANGOSTUDIO_LIVE_AGENT_SMOKE names the targets to try, and
  // MANGOSTUDIO_LIVE_AGENT_REFUSALS the refusal cases.
  'tests/integration/services/rust-runtime-external-agents-live-smoke.integration.test.ts',
] as const;

export interface LaneRelevance {
  /** The Rust workspace lanes must run. */
  readonly rust: boolean;
  /** The real-binary qualification lane must run. */
  readonly qualification: boolean;
}

/**
 * True when `path` matches one of the GitHub `paths` globs.
 *
 * @example
 * matchesAnyPath('crates/x/src/lib.rs', ['crates/**']); // true
 */
function matchesAnyPath(path: string, globs: readonly string[]): boolean {
  return globs.some((glob) => new Bun.Glob(glob).match(path));
}

/**
 * Classifies a pull request's changed paths into the lanes they make
 * relevant. An empty list is refused rather than read as "nothing relevant",
 * so a broken diff can never skip a lane.
 *
 * @example
 * classifyChangedPaths(['apps/api/src/services/tools/arg-parsing.ts']);
 * // { rust: false, qualification: true }
 */
export function classifyChangedPaths(paths: readonly string[]): LaneRelevance {
  validateChangedPaths(paths);
  return {
    rust: paths.some((path) => matchesAnyPath(path, RUST_WORKSPACE_PATHS)),
    qualification: paths.some((path) => matchesAnyPath(path, QUALIFICATION_PATHS)),
  };
}

export interface QualificationSuites {
  /** Test files under `tests/unit/`, run on one isolated worker like the unit lane. */
  readonly unit: readonly string[];
  /** Every other Rust-backed test file. */
  readonly integration: readonly string[];
}

const IMPORT_SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)['"](\.{1,2}\/[^'"]+)['"]/g;
const SOURCE_EXTENSIONS = ['', '.ts', '.tsx', '/index.ts', '/index.tsx'];

function listSources(dir: string): string[] {
  const found: string[] = [];
  const entries = readdirSync(dir, { withFileTypes: true }).sort((x, y) =>
    x.name < y.name ? -1 : x.name > y.name ? 1 : 0
  );
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      found.push(...listSources(path));
      continue;
    }
    if (/\.tsx?$/.test(entry.name)) found.push(path);
  }
  return found;
}

function resolveImport(fromFile: string, specifier: string): string | undefined {
  const base = resolve(dirname(fromFile), specifier);
  for (const extension of SOURCE_EXTENSIONS) {
    const candidate = base + extension;
    try {
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      // Not this extension; try the next one.
    }
  }
  return undefined;
}

function relativeImports(file: string, cache: Map<string, string[]>): string[] {
  const cached = cache.get(file);
  if (cached) return cached;
  const text = readFileSync(file, 'utf8');
  const imports: string[] = [];
  for (const match of text.matchAll(IMPORT_SPECIFIER)) {
    const resolved = resolveImport(file, match[1] as string);
    if (resolved) imports.push(resolved);
  }
  cache.set(file, imports);
  return imports;
}

/**
 * A plain reachability search from one test file, with its own visited set.
 * Nothing but the parsed import lists is shared between searches: a module
 * judged unreachable while an import cycle through it was still open can
 * reach the resolver by another path, so no per-module verdict is reused.
 */
function reachesResolver(start: string, resolver: string, imports: Map<string, string[]>): boolean {
  const visited = new Set<string>();
  const stack = [start];
  while (stack.length > 0) {
    const file = stack.pop() as string;
    if (file === resolver) return true;
    if (visited.has(file)) continue;
    visited.add(file);
    stack.push(...relativeImports(file, imports));
  }
  return false;
}

/**
 * Finds every Rust-backed test file under `<root>/apps/api/tests`: a
 * `*.test.ts` whose relative-import closure reaches
 * {@link RUST_BINARY_RESOLVER}, minus `excluded` ({@link OPT_IN_TESTS} by
 * default). Paths are relative to `apps/api`, sorted, split into the unit and
 * integration suites.
 *
 * @example
 * const { unit, integration } = discoverQualificationTests(process.cwd());
 */
export function discoverQualificationTests(
  root: string,
  excluded: readonly string[] = OPT_IN_TESTS
): QualificationSuites {
  const apiDir = join(root, API_DIR);
  const resolver = join(root, RUST_BINARY_RESOLVER);
  const imports = new Map<string, string[]>();
  const unit: string[] = [];
  const integration: string[] = [];
  const tests = listSources(join(apiDir, 'tests')).filter((file) => file.endsWith('.test.ts'));
  for (const file of tests) {
    if (!reachesResolver(file, resolver, imports)) continue;
    const path = toPosixPath(relative(apiDir, file));
    if (excluded.includes(path)) continue;
    (path.startsWith('tests/unit/') ? unit : integration).push(path);
  }
  return { unit: unit.sort(), integration: integration.sort() };
}
