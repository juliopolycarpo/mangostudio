import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from 'bun:test';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { ROOT_DIR } from '../lib/config';
import { createImportCycleCommand } from '../lib/import-cycle-command';
import { scanImportCycles } from '../lib/import-cycles';
import { protocolCheckTasks } from '../protocol/tasks';
import { countCircularDeps } from '../qa-gate/collect/circular';
import { runCapture } from '../qa-gate/collect/support';
import { canonicalPath } from './support/canonical-path';
import { readText } from './support/read-text';

// These cases start the real scanner and check up to three times each: 2 to 7 s on a quiet
// machine, over the lane's 15 s on an overloaded one. The limit covers this file only.
setDefaultTimeout(60_000);

const WORKSPACES = ['apps/api', 'apps/frontend', 'apps/shared', 'packages/protocol'];
const NO_IMPORT_CYCLES = 'import/no-cycle';
const NO_SELF_IMPORT = 'import/no-self-import';
const DEPENDENCY_LINKS = ['.bin', '@typescript', 'turbo', 'typescript', 'typebox'];
const VALUE_CYCLE = {
  'a.ts': "import { b } from './b';\n\nexport function a(): number {\n  return b();\n}\n",
  'b.ts': "import { a } from './a';\n\nexport function b(): number {\n  return a();\n}\n",
};
const TYPE_CYCLE = {
  'a.ts': "import type { B } from './b';\n\nexport type A = { b?: B };\n",
  'b.ts': "import type { A } from './a';\n\nexport type B = { a?: A };\n",
};

/**
 * One cycle injected into a fixture. Several cases share a fixture and a scan,
 * so every failure message names its case.
 * @example
 * { name: 'ignored generated type cycle', dir: 'build', files: TYPE_CYCLE, rule: NO_IMPORT_CYCLES }
 */
interface CycleCase {
  readonly name: string;
  /** Workspace-relative directory the files are written to; unique per case. */
  readonly dir: string;
  readonly files: Readonly<Record<string, string>>;
  /** The rule the scanner must report on one of the case's files. */
  readonly rule: string;
}

interface CheckRun {
  readonly exitCode: number | null;
  readonly output: string;
}

let baseFixture = '';
const fixtures: string[] = [];

/**
 * Everything a workspace check reads except `node_modules`, written once per
 * file. Nothing runs inside it; `createFixture` hands out copies.
 */
function buildBaseFixture(): string {
  const root = canonicalPath(mkdtempSync(join(tmpdir(), 'mango-import-cycles-base-')));
  cpSync(join(ROOT_DIR, 'scripts/lib'), join(root, 'scripts/lib'), { recursive: true });
  writeFileSync(join(root, 'scripts/check.ts'), readText('scripts/check.ts'));
  writeFileSync(
    join(root, 'scripts/check-import-cycles.ts'),
    readText('scripts/check-import-cycles.ts')
  );
  writeFileSync(
    join(root, 'scripts/check-source-scan.ts'),
    readText('scripts/check-source-scan.ts')
  );
  for (const file of [
    'package.json',
    'bun.lock',
    'turbo.jsonc',
    'bunfig.toml',
    'tsconfig.json',
    '.gitignore',
  ]) {
    writeFileSync(join(root, file), readText(file));
  }
  // `package.json` names `patchedDependencies` files and `bun.lock` records
  // them. Turbo 2.11.11 reads those paths during package discovery and aborts
  // with "No such file or directory" when the fixture lacks `patches/`.
  cpSync(join(ROOT_DIR, 'patches'), join(root, 'patches'), { recursive: true });
  const git = Bun.spawnSync(['git', 'init', '-q'], { cwd: root, stderr: 'pipe' });
  expect(
    git.exitCode,
    `git init in ${root}: expected exit 0 | received ${git.exitCode}: ${git.stderr.toString()}`
  ).toBe(0);
  for (const workspace of WORKSPACES) {
    mkdirSync(join(root, workspace, 'src'), { recursive: true });
    mkdirSync(join(root, workspace, 'tests'), { recursive: true });
    writeFileSync(join(root, workspace, 'src/index.ts'), 'export const leaf = 1;\n');
    // Keep the actual lint/check scripts. This named fake isolates typecheck
    // I/O so a missing application fixture never causes the expected failure.
    const manifest = readText(`${workspace}/package.json`).replace(
      '"typecheck": "bun check --no-script"',
      '"typecheck": "bun ./fake-typecheck.ts"'
    );
    writeFileSync(join(root, workspace, 'fake-typecheck.ts'), 'process.exit(0);\n');
    writeFileSync(join(root, workspace, 'package.json'), manifest);
    if (workspace.startsWith('apps/')) {
      for (const file of ['AGENTS.md', 'bunfig.toml']) {
        writeFileSync(join(root, workspace, file), readText(`${workspace}/${file}`));
      }
    }
  }
  return root;
}

function linkDependencies(root: string): void {
  mkdirSync(join(root, 'node_modules'), { recursive: true });
  // Windows .bin wrappers resolve package paths relative to node_modules.
  // Scoped package links in Bun's isolated layout also need their sibling store.
  const dependencies = existsSync(join(ROOT_DIR, 'node_modules/.bun'))
    ? [...DEPENDENCY_LINKS, '.bun']
    : DEPENDENCY_LINKS;
  for (const dependency of dependencies) {
    symlinkSync(
      join(ROOT_DIR, `node_modules/${dependency}`),
      join(root, `node_modules/${dependency}`),
      'junction'
    );
  }
}

/**
 * An isolated copy of the base fixture with its dependencies linked, removed by
 * the next `afterEach` (a batch hook's copy goes after the batch's first test,
 * which is harmless because a scan keeps only plain output). The links are made
 * per copy because a copied junction is not portable.
 * @example
 * const root = createFixture();
 */
function createFixture(parent: string = tmpdir()): string {
  if (!baseFixture) {
    throw new Error(
      `createFixture() ran before the base fixture existed | received baseFixture ${JSON.stringify(baseFixture)}, expected the directory built by this file's beforeAll`
    );
  }
  const root = canonicalPath(mkdtempSync(join(parent, 'mango-import-cycles-')));
  fixtures.push(root);
  cpSync(baseFixture, root, { recursive: true });
  linkDependencies(root);
  return root;
}

function removeFixtures(): void {
  for (const root of fixtures.splice(0)) rmSync(root, { recursive: true, force: true });
}

function injectCycle(root: string, dir: string, files: Readonly<Record<string, string>>): void {
  mkdirSync(join(root, dir), { recursive: true });
  for (const [name, contents] of Object.entries(files)) {
    writeFileSync(join(root, dir, name), contents);
  }
}

function injectCases(root: string, workspace: string, cases: readonly CycleCase[]): void {
  for (const { dir, files } of cases) injectCycle(root, join(workspace, dir), files);
}

/** Keep separately captured streams from merging a rule name with the next summary. */
function joinOutputStreams(stdout: string, stderr: string): string {
  return `${stdout}\n${stderr}`;
}

function requiredCheckCommand(workspace: string): string[] {
  // The protocol lane runs its cycle scan as its own task, outside Turbo.
  const protocolTask = protocolCheckTasks(['--ts-only'], { cargo: false, cargoHack: false }).find(
    (task) => task.label === 'protocol:cycles'
  );
  const command = workspace.startsWith('apps/')
    ? ['bun', 'run', 'check', `--${workspace.slice(5)}`]
    : [...(protocolTask?.cmd ?? [])];
  return command;
}

function runCheck(root: string, workspace: string): CheckRun {
  const result = Bun.spawnSync(requiredCheckCommand(workspace), {
    cwd: root,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  return {
    exitCode: result.exitCode,
    output: joinOutputStreams(result.stdout.toString(), result.stderr.toString()),
  };
}

/** The required check without blocking the event loop, so batch scans can overlap. */
async function runCheckAsync(root: string, workspace: string): Promise<CheckRun> {
  const child = Bun.spawn(requiredCheckCommand(workspace), {
    cwd: root,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    child.stdout.text(),
    child.stderr.text(),
    child.exited,
  ]);
  return { exitCode, output: joinOutputStreams(stdout, stderr) };
}

/**
 * Count cycles the way the QA gate does and keep the scanner output, so a
 * batch can check which of its cases the scanner named.
 * @example
 * const { circularDeps } = await scanCycles(root, ['apps/api']);
 */
async function scanCycles(
  root: string,
  roots: readonly string[]
): Promise<{ circularDeps: number; output: string }> {
  const outputs: string[] = [];
  const circularDeps = await countCircularDeps(roots, async (cmd) => {
    const result = await runCapture(cmd, { cwd: root });
    outputs.push(joinOutputStreams(result.stdout, result.stderr));
    return result;
  });
  return { circularDeps, output: outputs.join('\n') };
}

/**
 * Keep the required verdict and its raw logs beside the direct scanner evidence.
 * Turbo can interleave stdout/stderr chunks inside a diagnostic's rule name.
 * @example
 * const scan = await scanCheckedCycles(root, 'apps/api');
 * expectCheck(scan.required, 'fail', 'API cycle fixture');
 */
async function scanCheckedCycles(
  root: string,
  workspace: string,
  commands: {
    runCheck: (root: string, workspace: string) => CheckRun | Promise<CheckRun>;
    scanCycles: typeof scanCycles;
  } = {
    runCheck: runCheckAsync,
    scanCycles,
  }
) {
  const required = await commands.runCheck(root, workspace);
  try {
    const counted = await commands.scanCycles(root, [workspace]);
    return { required, circularDeps: counted.circularDeps, output: counted.output };
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    throw new Error(
      `${workspace}: expected a complete direct cycle scan | received: ${detail}\nRequired check exit: ${required.exitCode}\nRequired check output:\n${required.output}`,
      { cause }
    );
  }
}

async function countCycles(root: string, roots: readonly string[]): Promise<number> {
  return (await scanCycles(root, roots)).circularDeps;
}

function expectCycleCount(
  actual: number,
  expected: number,
  context: string,
  requiredOutput = ''
): void {
  const details = requiredOutput ? `\nRequired check output:\n${requiredOutput}` : '';
  expect(
    actual,
    `${context}: expected ${expected} circular dependencies | received ${actual}${details}`
  ).toBe(expected);
}

function expectCheck(run: CheckRun, outcome: 'pass' | 'fail', context: string): void {
  expect(
    run.exitCode === 0,
    `${context}: expected the check to ${outcome} | received exit ${run.exitCode}\n${run.output}`
  ).toBe(outcome === 'pass');
}

const posix = (text: string): string => text.replaceAll('\\', '/');

/** Whole path segments only, so `self/a.ts` never matches `type-self/a.ts`. */
const isFile = (path: string, file: string): boolean => `/${path}`.endsWith(`/${file}`);

/** Cycle diagnostic headers, `<path>:<line>:<column> <rule>`, from a check or lint output. */
function diagnosticHeaders(output: string): Array<{ file: string; rule: string }> {
  return [...posix(output).matchAll(/(\S+):\d+:\d+ (import\/\S+)/g)].map(([, file, rule]) => ({
    file,
    rule,
  }));
}

test('keeps a diagnostic header separate from the other output stream', () => {
  const diagnostic = `apps/frontend/build/self-js/a.js:1:1 ${NO_SELF_IMPORT}`;
  const summary = 'Checked 18 files in 7ms. No fixes applied.';
  for (const [stdout, stderr] of [
    [diagnostic, summary],
    [summary, diagnostic],
  ]) {
    expect(diagnosticHeaders(joinOutputStreams(stdout, stderr))).toEqual([
      { file: 'apps/frontend/build/self-js/a.js', rule: NO_SELF_IMPORT },
    ]);
  }
});

/**
 * Assert direct scanner output flagged this case and named every one of its files.
 * Scoped to the case's own files so another case's diagnostics cannot satisfy it.
 * @example
 * expectCaseReported(scan.output, IGNORED_CASES['apps/api'][0], scan.required.output);
 */
function expectCaseReported(
  output: string,
  { name, dir, files, rule }: CycleCase,
  requiredOutput = ''
): void {
  const caseFiles = Object.keys(files).map((file) => `${dir}/${file}`);
  const headers = diagnosticHeaders(output);
  const reported = headers.filter((header) => caseFiles.some((file) => isFile(header.file, file)));
  const received = JSON.stringify(headers.map((header) => `${header.file} ${header.rule}`));
  const context = requiredOutput ? `\nRequired check output:\n${requiredOutput}` : '';
  expect(
    reported.map((header) => header.rule),
    `${name}: expected ${rule} reported on one of ${caseFiles.join(', ')} | received ${received}${context}`
  ).toContain(rule);
  const mentioned = posix(output).split(/[\s:'",]+/);
  for (const file of caseFiles) {
    expect(
      mentioned.some((token) => isFile(token, file)),
      `${name}: expected the output to name ${file} | received ${received}${context}`
    ).toBe(true);
  }
}

/** Scans registered by `defineBatch`, started together by the file-level hook. */
const batchScans: Array<() => Promise<unknown>> = [];
const SCAN_CONCURRENCY = 4;
// The file-level hook waits for all ten scans. One scan took up to 5.5 s on a
// loaded Windows runner, and the default 15 s hook timeout dropped the file's
// 84 cases there.
const BATCH_SCAN_TIMEOUT_MS = 120_000;

/**
 * Run every registered batch scan, a few at a time. The scans are separate
 * processes over separate fixtures and `scanCheckedCycles` waits on them
 * without blocking, so they overlap instead of queueing one hook after another.
 * Each result is kept for its batch, and a failed scan fails only that batch.
 */
async function startBatchScans(): Promise<void> {
  const queue = [...batchScans];
  const worker = async (): Promise<void> => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      await next().catch(() => undefined);
    }
  };
  await Promise.all(Array.from({ length: SCAN_CONCURRENCY }, worker));
}

/**
 * Register one describe whose hook waits for its scan of all cases. A test per
 * case checks its own slice of that scan and `assertWhole` checks what only the
 * whole scan can say (exit code, cycle count). The scan is read-only after the
 * hook, so the tests are order-insensitive.
 * @example
 * defineBatch('apps/api rejects', cases, () => scanWorkspaceCases('apps/api', cases), assertFails);
 */
function defineBatch<Scan extends { readonly output: string; readonly required?: CheckRun }>(
  title: string,
  cases: readonly CycleCase[],
  scan: () => Scan | Promise<Scan>,
  assertWhole: (scan: Scan) => void
): void {
  let started: Promise<Scan> | undefined;
  batchScans.push(() => (started = Promise.resolve().then(scan)));
  describe(title, () => {
    let result: Scan;
    beforeAll(async () => {
      if (!started) {
        throw new Error(
          `${title}: expected the file-level beforeAll to start this scan | received no started scan`
        );
      }
      result = await started;
    });
    test(`rejects all ${cases.length} cases together`, () => assertWhole(result));
    for (const batchCase of cases) {
      test(`rejects the ${batchCase.name} and names its files`, () => {
        expectCaseReported(result.output, batchCase, result.required?.output);
      });
    }
  });
}

// Cycles under paths the ordinary lint and format checks ignore.
const IGNORED_CASES: Record<string, CycleCase[]> = {
  'apps/api': [
    {
      name: 'ignored generated type cycle',
      dir: 'build/generated-types',
      files: TYPE_CYCLE,
      rule: NO_IMPORT_CYCLES,
    },
    {
      name: 'large ignored generated TypeScript cycle',
      dir: 'build/oversized',
      files: { ...TYPE_CYCLE, 'a.ts': `/*${'x'.repeat(1024 * 1024)}*/\n${TYPE_CYCLE['a.ts']}` },
      rule: NO_IMPORT_CYCLES,
    },
    {
      name: 'independent JavaScript cycle without a TS importer',
      dir: 'build/independent-js',
      files: {
        'self.js':
          "import { self as again } from './self.js';\nexport const self = () => again();\n",
      },
      rule: NO_SELF_IMPORT,
    },
  ],
  'apps/frontend': [
    {
      name: 'ignored generated type cycle',
      dir: 'build/generated-types',
      files: TYPE_CYCLE,
      rule: NO_IMPORT_CYCLES,
    },
    {
      name: 'generated route tree self-import',
      dir: 'src',
      files: {
        'routeTree.gen.ts':
          "import { routeTree as self } from './routeTree.gen';\nexport const routeTree = () => self();\n",
      },
      rule: NO_SELF_IMPORT,
    },
    {
      name: 'TSX cycle excluded only by the gitignore',
      dir: 'build',
      files: {
        'a.tsx': "import { b } from './b';\nexport const a = () => b();\n",
        'b.tsx': "import { a } from './a';\nexport const b = () => a();\n",
      },
      rule: NO_IMPORT_CYCLES,
    },
  ],
  'apps/shared': [
    {
      name: 'ignored generated type cycle',
      dir: 'build/generated-types',
      files: TYPE_CYCLE,
      rule: NO_IMPORT_CYCLES,
    },
    {
      name: 'generated runtime-contract cycle',
      dir: 'src/runtime-contract/generated',
      files: TYPE_CYCLE,
      rule: NO_IMPORT_CYCLES,
    },
  ],
  'packages/protocol': [
    {
      name: 'ignored generated type cycle',
      dir: 'build/generated-types',
      files: TYPE_CYCLE,
      rule: NO_IMPORT_CYCLES,
    },
    {
      name: 'declaration cycle',
      dir: 'build/declarations',
      files: { 'a.d.ts': TYPE_CYCLE['a.ts'], 'b.d.ts': TYPE_CYCLE['b.ts'] },
      rule: NO_IMPORT_CYCLES,
    },
  ],
};

// Cycles outside src and tests that normal lint scope still covers.
const VISIBLE_CASES: CycleCase[] = [
  { name: 'value cycle', dir: 'value-cycle', files: VALUE_CYCLE, rule: NO_IMPORT_CYCLES },
  { name: 'type cycle', dir: 'type-cycle', files: TYPE_CYCLE, rule: NO_IMPORT_CYCLES },
];

// Count-only kinds: each is one cycle in its own directory of apps/api.
const KIND_CASES: CycleCase[] = [
  {
    name: 're-export cycle',
    dir: 'reexport',
    files: {
      'a.ts': "export { b as a } from './b';\n",
      'b.ts': "export { a as b } from './a';\n",
    },
    rule: NO_IMPORT_CYCLES,
  },
  {
    name: 'dynamic cycle',
    dir: 'dynamic',
    files: {
      'a.ts': "export const a = () => import('./b');\n",
      'b.ts': "export const b = () => import('./a');\n",
    },
    rule: NO_IMPORT_CYCLES,
  },
  {
    name: 'CommonJS cycle',
    dir: 'commonjs',
    files: {
      'a.ts': "const { b } = require('./b');\nexports.a = () => b();\n",
      'b.ts': "const { a } = require('./a');\nexports.b = () => a();\n",
    },
    rule: NO_IMPORT_CYCLES,
  },
  {
    name: 'named type cycle',
    dir: 'named-type',
    files: {
      'a.ts': "import { type B } from './b';\nexport type A = { b?: B };\n",
      'b.ts': "import { type A } from './a';\nexport type B = { a?: A };\n",
    },
    rule: NO_IMPORT_CYCLES,
  },
  {
    name: 'import type expression cycle',
    dir: 'import-type-expression',
    files: {
      'a.ts': "export type A = { b?: import('./b').B };\n",
      'b.ts': "export type B = { a?: import('./a').A };\n",
    },
    rule: NO_IMPORT_CYCLES,
  },
  {
    name: 'import equals cycle',
    dir: 'import-equals',
    files: {
      'a.ts': "import b = require('./b');\nexport const a = () => b.b();\n",
      'b.ts': "import a = require('./a');\nexport const b = () => a.a();\n",
    },
    rule: NO_IMPORT_CYCLES,
  },
  {
    name: 'self cycle',
    dir: 'self',
    files: { 'a.ts': "import { a as self } from './a';\nexport const a = () => self();\n" },
    rule: NO_SELF_IMPORT,
  },
  {
    name: 'type self cycle',
    dir: 'type-self',
    files: { 'a.ts': "import type { A as Self } from './a';\nexport type A = { a?: Self };\n" },
    rule: NO_SELF_IMPORT,
  },
];

/** The JS-family cycle for one extension and kind; `cjs` uses `require`. */
function scriptCycleFiles(extension: string, kind: 'pair' | 'self'): Record<string, string> {
  const first = `a.${extension}`;
  const second = `b.${extension}`;
  if (extension === 'cjs') {
    return kind === 'self'
      ? { [first]: `const { a: again } = require('./${first}');\nexports.a = () => again();\n` }
      : {
          [first]: `const { b } = require('./${second}');\nexports.a = () => b();\n`,
          [second]: `const { a } = require('./${first}');\nexports.b = () => a();\n`,
        };
  }
  const returnType = extension === 'mts' || extension === 'cts' ? ': number' : '';
  return kind === 'self'
    ? {
        [first]: `import { a as again } from './${first}';\nexport const a = ()${returnType} => again();\n`,
      }
    : {
        [first]: `import { b } from './${second}';\nexport const a = ()${returnType} => b();\n`,
        [second]: `import { a } from './${first}';\nexport const b = ()${returnType} => a();\n`,
      };
}

// Every extension x kind pair gets its own ignored build directory and TS entry file.
const EXTENSION_CASES: CycleCase[] = ['js', 'jsx', 'mjs', 'cjs', 'mts', 'cts'].flatMap(
  (extension) =>
    (['pair', 'self'] as const).map((kind) => ({
      name: `TS-imported ${extension} ${kind} cycle`,
      dir: `build/${kind}-${extension}`,
      files: scriptCycleFiles(extension, kind),
      rule: kind === 'self' ? NO_SELF_IMPORT : NO_IMPORT_CYCLES,
    }))
);

const FRONTEND_TSCONFIG = `${JSON.stringify(
  {
    compilerOptions: {
      target: 'ES2022',
      module: 'ESNext',
      moduleResolution: 'bundler',
      allowImportingTsExtensions: true,
      jsx: 'preserve',
      noEmit: true,
      strict: true,
      types: [],
    },
    include: ['src/**/*.ts'],
  },
  null,
  2
)}\n`;

/**
 * Typecheck, required check and cycle count over one frontend fixture holding
 * every extension case, each imported from its own TS entry under `src`.
 */
async function scanExtensionCases(cases: readonly CycleCase[]) {
  const root = createFixture();
  injectCases(root, 'apps/frontend', cases);
  for (const { dir, files } of cases) {
    injectCycle(root, 'apps/frontend/src', {
      [`entry-${basename(dir)}.ts`]: `import '../${dir}/${Object.keys(files)[0]}';\n\nexport const value = 1;\n`,
    });
  }
  writeFileSync(join(root, 'apps/frontend/package.json'), readText('apps/frontend/package.json'));
  writeFileSync(join(root, 'apps/frontend/tsconfig.json'), FRONTEND_TSCONFIG);
  const formatConfig = Bun.spawnSync(['bun', 'fmt', 'apps/frontend/tsconfig.json'], {
    cwd: root,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  expect(
    formatConfig.exitCode,
    `bun fmt of apps/frontend/tsconfig.json: expected exit 0 | received ${formatConfig.exitCode}: ${formatConfig.stderr.toString()}`
  ).toBe(0);
  const typecheck = Bun.spawnSync(['bun', 'run', 'typecheck'], {
    cwd: join(root, 'apps/frontend'),
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const scan = await scanCheckedCycles(root, 'apps/frontend');
  return {
    typecheck: { exitCode: typecheck.exitCode, output: typecheck.stderr.toString() },
    ...scan,
  };
}

/** Count and run the required check over a workspace holding every case. */
function scanWorkspaceCases(workspace: string, cases: readonly CycleCase[]) {
  const root = createFixture();
  injectCases(root, workspace, cases);
  return scanCheckedCycles(root, workspace);
}

function scanKinds(cases: readonly CycleCase[]) {
  const root = createFixture();
  injectCases(root, 'apps/api', cases);
  return scanCycles(root, ['apps/api']);
}

const CONTROLLED_SELF_IMPORT: CycleCase = {
  name: 'controlled JSX self import',
  dir: 'build/self-jsx',
  files: { 'a.jsx': "import { a } from './a.jsx';\nexport { a };\n" },
  rule: NO_SELF_IMPORT,
};
const DIRECT_SELF_IMPORT = `apps/frontend/build/self-jsx/a.jsx:1:1 ${NO_SELF_IMPORT} ━━━━━\n`;
const MANGLED_REQUIRED_OUTPUT =
  'apps/frontend/build/self-jsx/a.jsx:1:1 lint/nursery/no' +
  'Checked 18 files in 7ms. No fixes applied.\n' +
  'self-import ━━━━━\n';

const CONTROLLED_PRESENTATIONS = [
  {
    name: 'interleaved JSX rule',
    cycle: CONTROLLED_SELF_IMPORT,
    requiredOutput: MANGLED_REQUIRED_OUTPUT,
    directOutput: DIRECT_SELF_IMPORT,
  },
  {
    name: 'missing MTS header',
    cycle: {
      name: 'controlled MTS self import',
      dir: 'build/self-mts',
      files: { 'a.mts': "import { a } from './a.mts';\nexport { a };\n" },
      rule: NO_SELF_IMPORT,
    },
    requiredOutput: `apps/frontend/build/self-js/a.js:1:1 ${NO_SELF_IMPORT} ━━━━━\nChecked 18 files in 7ms. No fixes applied.\n`,
    directOutput: `apps/frontend/build/self-mts/a.mts:1:1 ${NO_SELF_IMPORT} ━━━━━\n`,
  },
  {
    name: 'MJS rule joined to summary',
    cycle: {
      name: 'controlled MJS self import',
      dir: 'build/self-mjs',
      files: { 'a.mjs': "import { a } from './a.mjs';\nexport { a };\n" },
      rule: NO_SELF_IMPORT,
    },
    requiredOutput: `apps/frontend/build/self-mjs/a.mjs:1:1 ${NO_SELF_IMPORT}Checked 18 files in 7ms. No fixes applied.\n`,
    directOutput: `apps/frontend/build/self-mjs/a.mjs:1:1 ${NO_SELF_IMPORT} ━━━━━\n`,
  },
] satisfies ReadonlyArray<{
  name: string;
  cycle: CycleCase;
  requiredOutput: string;
  directOutput: string;
}>;

/** Named command fake retaining the required verdict and separately captured scanner output. */
class FakeCycleCommands {
  readonly calls: Array<{ root: string; roots: readonly string[]; kind: string }> = [];

  constructor(
    readonly exitCode = 1,
    readonly output = DIRECT_SELF_IMPORT,
    readonly circularDeps = 1,
    readonly requiredFailure?: Error,
    readonly scanFailure?: Error,
    readonly requiredOutput = MANGLED_REQUIRED_OUTPUT
  ) {}

  readonly runCheck = (root: string, workspace: string): CheckRun => {
    this.calls.push({ root, roots: [workspace], kind: 'required' });
    if (this.requiredFailure) throw this.requiredFailure;
    return { exitCode: this.exitCode, output: this.requiredOutput };
  };

  readonly scanCycles = (root: string, roots: readonly string[]) => {
    this.calls.push({ root, roots, kind: 'direct' });
    if (this.scanFailure) return Promise.reject(this.scanFailure);
    return Promise.resolve({ circularDeps: this.circularDeps, output: this.output });
  };
}

describe('checked cycle evidence', () => {
  test.each(CONTROLLED_PRESENTATIONS)(
    'keeps exact direct diagnostics with $name',
    async ({ cycle, requiredOutput, directOutput }) => {
      const commands = new FakeCycleCommands(
        1,
        directOutput,
        1,
        undefined,
        undefined,
        requiredOutput
      );
      const scan = await scanCheckedCycles('/controlled-fixture', 'apps/frontend', commands);

      expectCheck(scan.required, 'fail', 'controlled required check');
      expectCaseReported(scan.output, cycle, scan.required.output);
      expectCycleCount(scan.circularDeps, 1, 'controlled direct count', scan.required.output);
      expect(scan.required.output).toBe(requiredOutput);
      expect(commands.calls).toEqual([
        { root: '/controlled-fixture', roots: ['apps/frontend'], kind: 'required' },
        { root: '/controlled-fixture', roots: ['apps/frontend'], kind: 'direct' },
      ]);
    }
  );

  test.each(CONTROLLED_PRESENTATIONS)(
    'rejects missing direct evidence with $name',
    async ({ cycle, requiredOutput }) => {
      const commands = new FakeCycleCommands(1, '', 1, undefined, undefined, requiredOutput);
      const scan = await scanCheckedCycles('/controlled-fixture', 'apps/frontend', commands);
      const file = `${cycle.dir}/${Object.keys(cycle.files)[0]}`;

      expectCheck(scan.required, 'fail', 'controlled required check');
      expectCycleCount(scan.circularDeps, 1, 'retained direct count', scan.required.output);
      const assertCase = () => expectCaseReported(scan.output, cycle, scan.required.output);
      expect(assertCase).toThrow(`expected ${NO_SELF_IMPORT} reported on one of ${file}`);
      expect(assertCase).toThrow(`Required check output:\n${requiredOutput}`);
    }
  );

  test('still rejects required success and retains its raw failure context', async () => {
    const commands = new FakeCycleCommands(0);
    const scan = await scanCheckedCycles('/controlled-fixture', 'apps/frontend', commands);

    expect(() => expectCheck(scan.required, 'fail', 'controlled required check')).toThrow(
      `expected the check to fail | received exit 0\n${MANGLED_REQUIRED_OUTPUT}`
    );
  });

  test('does not substitute a direct scan when the required command cannot run', async () => {
    const failure = new Error('controlled required command unavailable');
    const commands = new FakeCycleCommands(1, DIRECT_SELF_IMPORT, 1, failure);

    await expect(scanCheckedCycles('/controlled-fixture', 'apps/frontend', commands)).rejects.toBe(
      failure
    );
    expect(commands.calls).toEqual([
      { root: '/controlled-fixture', roots: ['apps/frontend'], kind: 'required' },
    ]);
  });

  test('retains required exit and output when the direct scan rejects', async () => {
    const failure = new Error('Scanner output {} expected a cycles array');
    const commands = new FakeCycleCommands(1, DIRECT_SELF_IMPORT, 1, undefined, failure);
    const error = await scanCheckedCycles('/controlled-fixture', 'apps/frontend', commands).catch(
      (caught) => caught
    );

    expect(error).toBeInstanceOf(Error);
    expect(error.message).toContain('Required check exit: 1');
    expect(error.message).toContain(`Required check output:\n${MANGLED_REQUIRED_OUTPUT}`);
    expect(error.message).toContain(failure.message);
    expect(error.cause).toBe(failure);
    expect(commands.calls).toEqual([
      { root: '/controlled-fixture', roots: ['apps/frontend'], kind: 'required' },
      { root: '/controlled-fixture', roots: ['apps/frontend'], kind: 'direct' },
    ]);
  });

  test.each([
    ['missing rule', ''],
    ['wrong rule', DIRECT_SELF_IMPORT.replace(NO_SELF_IMPORT, NO_IMPORT_CYCLES)],
    ['wrong path', DIRECT_SELF_IMPORT.replace('build/self-jsx', 'build/unrelated')],
  ])('still rejects %s in direct diagnostics', async (_name, output) => {
    const commands = new FakeCycleCommands(1, output);
    const scan = await scanCheckedCycles('/controlled-fixture', 'apps/frontend', commands);

    expect(() =>
      expectCaseReported(scan.output, CONTROLLED_SELF_IMPORT, scan.required.output)
    ).toThrow(`expected ${NO_SELF_IMPORT} reported on one of build/self-jsx/a.jsx`);
    expect(() =>
      expectCaseReported(scan.output, CONTROLLED_SELF_IMPORT, scan.required.output)
    ).toThrow(`Required check output:\n${MANGLED_REQUIRED_OUTPUT}`);
  });

  test('still rejects a wrong direct cycle count', async () => {
    const commands = new FakeCycleCommands(1, DIRECT_SELF_IMPORT, 0);
    const scan = await scanCheckedCycles('/controlled-fixture', 'apps/frontend', commands);

    const assertCount = () =>
      expectCycleCount(scan.circularDeps, 1, 'controlled direct count', scan.required.output);
    expect(assertCount).toThrow('expected 1 circular dependencies | received 0');
    expect(assertCount).toThrow(`Required check output:\n${MANGLED_REQUIRED_OUTPUT}`);
  });
});

beforeAll(async () => {
  baseFixture = buildBaseFixture();
  // Awaited: some cases here change PATH, and a scan spawned beside them
  // cannot find bun.
  await startBatchScans();
}, BATCH_SCAN_TIMEOUT_MS);

afterEach(removeFixtures);

afterAll(() => {
  removeFixtures();
  rmSync(baseFixture, { recursive: true, force: true });
});

describe('import cycle checks', () => {
  defineBatch(
    'TS-imported JS-family cycles with real typechecking',
    EXTENSION_CASES,
    () => scanExtensionCases(EXTENSION_CASES),
    (scan) => {
      const names = EXTENSION_CASES.map(({ name }) => name).join(', ');
      expect(
        {
          typecheck: scan.typecheck.exitCode,
          required: scan.required.exitCode,
          circularDeps: scan.circularDeps,
        },
        `expected typecheck 0, required check 1 and ${EXTENSION_CASES.length} cycles (${names}) | tsc stderr, required check and direct scanner output:\n${scan.typecheck.output}\n${scan.required.output}\n${scan.output}`
      ).toEqual({ typecheck: 0, required: 1, circularDeps: EXTENSION_CASES.length });
    }
  );

  for (const [workspace, cases] of Object.entries(IGNORED_CASES)) {
    defineBatch(
      `${workspace} cycles under paths ignored by the actual config`,
      cases,
      () => scanWorkspaceCases(workspace, cases),
      (scan) => {
        expectCheck(scan.required, 'fail', `${workspace} with ${cases.length} ignored cycles`);
        expectCycleCount(
          scan.circularDeps,
          cases.length,
          `${workspace} ignored cycles`,
          scan.required.output
        );
      }
    );
  }

  for (const workspace of WORKSPACES) {
    defineBatch(
      `${workspace} cycles outside src and tests`,
      VISIBLE_CASES,
      () => scanWorkspaceCases(workspace, VISIBLE_CASES),
      (scan) =>
        expectCheck(scan.required, 'fail', `${workspace} with ${VISIBLE_CASES.length} cycles`)
    );
  }

  defineBatch(
    'apps/api cycle kinds counted from cycle scanner output',
    KIND_CASES,
    () => scanKinds(KIND_CASES),
    (scan) => expectCycleCount(scan.circularDeps, KIND_CASES.length, 'apps/api cycle kinds')
  );

  test('runs the required check without blocking and reports the same verdict as the blocking run', async () => {
    const root = createFixture();
    const clean = await runCheckAsync(root, 'apps/api');
    expectCheck(clean, 'pass', 'apps/api async check of a clean fixture');
    injectCycle(root, 'apps/api/src', TYPE_CYCLE);
    const cyclic = await runCheckAsync(root, 'apps/api');
    expectCheck(
      cyclic,
      'fail',
      'apps/api async check with src/a.ts and src/b.ts importing each other'
    );
    expect(cyclic.output).toContain(NO_IMPORT_CYCLES);
  });

  test('rejects an ignored cycle introduced after a clean required workspace check', async () => {
    const root = createFixture();
    expectCheck(runCheck(root, 'apps/api'), 'pass', 'apps/api before injecting a cycle');
    injectCycle(root, 'apps/api/build', TYPE_CYCLE);
    const rejected = await scanCheckedCycles(root, 'apps/api');
    expectCheck(rejected.required, 'fail', 'apps/api after injecting build/a.ts and build/b.ts');
    expect(rejected.output).toContain(NO_IMPORT_CYCLES);
    expectCaseReported(
      rejected.output,
      { name: 'new ignored type cycle', dir: 'build', files: TYPE_CYCLE, rule: NO_IMPORT_CYCLES },
      rejected.required.output
    );
    expectCycleCount(rejected.circularDeps, 1, 'new ignored type cycle', rejected.required.output);
  });

  test.each(['clean', 'cyclic'] as const)(
    'checks %s imports after a large expression',
    async (state) => {
      const root = createFixture();
      const directory = 'build/large-expression';
      // Traverse a large syntax tree before the imports below. The scanner
      // must retain later pair and self-import edges without type inference.
      const heavy = `export const values = {\n${Array.from(
        { length: 120_000 },
        (_, index) => `p${index}: { n: ${index} },\n`
      ).join('')}};\n`;
      const files = {
        'heavy.ts':
          heavy +
          (state === 'cyclic'
            ? "import { b } from './b';\nexport const a = () => b();\n" +
              "import { values as self } from './heavy';\nexport { self };\n"
            : ''),
        ...(state === 'cyclic'
          ? { 'b.ts': "import { a } from './heavy';\nexport const b = () => a();\n" }
          : {}),
      };
      injectCycle(root, `apps/api/${directory}`, files);
      const scan = await scanCheckedCycles(root, 'apps/api');
      expectCheck(
        scan.required,
        state === 'clean' ? 'pass' : 'fail',
        `${state} large-expression fixture`
      );
      expectCycleCount(
        scan.circularDeps,
        state === 'clean' ? 0 : 2,
        `${state} large-expression fixture`,
        scan.required.output
      );
      if (state === 'clean') return;
      expectCaseReported(
        scan.output,
        {
          name: 'pair after a large expression',
          dir: directory,
          files,
          rule: NO_IMPORT_CYCLES,
        },
        scan.required.output
      );
      expectCaseReported(
        scan.output,
        {
          name: 'self import after a large expression',
          dir: directory,
          files: { 'heavy.ts': files['heavy.ts'] },
          rule: NO_SELF_IMPORT,
        },
        scan.required.output
      );
    }
  );

  test('counts the same cycle through a directory alias and the workspace gate', async () => {
    const root = createFixture();
    injectCycle(root, 'apps/api/build/aliased-cycle', TYPE_CYCLE);
    symlinkSync(join(root, 'apps/api'), join(root, 'api-alias'), 'junction');
    const required = runCheck(root, 'apps/api');
    expectCheck(required, 'fail', 'workspace check with an ignored type cycle');
    const direct = await countCycles(root, ['api-alias']);
    expectCycleCount(direct, 1, 'QA scan through a directory alias', required.output);
  });

  test('excludes generated build trees and resolved imports into them', async () => {
    const root = createFixture();
    for (const path of [
      'apps/api/dist',
      'apps/api/coverage',
      'apps/api/.turbo',
      '.mango/tmp',
      'target/debug',
      'crates/mango-protocol/fuzz/target/debug',
      '.claude/worktrees/agent-a/src',
    ]) {
      injectCycle(root, path, TYPE_CYCLE);
    }
    injectCycle(root, 'apps/api/src', { 'entry.ts': "import '../dist/output';\n" });
    injectCycle(root, 'apps/api/dist', { 'output.ts': "import '../src/entry';\n" });

    const ignored = await scanCycles(root, ['.']);
    expectCycleCount(ignored.circularDeps, 0, 'generated build output', ignored.output);
    expectCheck(runCheck(root, 'apps/api'), 'pass', 'workspace with generated build output');
    injectCycle(root, 'apps/api/src/generated', TYPE_CYCLE);
    expectCycleCount(await countCycles(root, ['.']), 1, 'source beside generated build output');
  });

  test('scans a UTF-8 source at the byte limit and keeps its import edges', () => {
    const root = createFixture();
    const limit = 4 * 1024 * 1024;
    const prefix = '/*é';
    const suffix = `*/\n${TYPE_CYCLE['a.ts']}`;
    const contents = prefix + 'x'.repeat(limit - Buffer.byteLength(prefix + suffix)) + suffix;
    injectCycle(root, 'apps/api/src/limit', { ...TYPE_CYCLE, 'a.ts': contents });

    expect(scanImportCycles(['apps/api'], root).map(({ files }) => files)).toEqual([
      ['apps/api/src/limit/a.ts', 'apps/api/src/limit/b.ts', 'apps/api/src/limit/a.ts'],
    ]);
  });

  test.each([
    ['short read', 'sample.ts: expected source to remain at 11 bytes | received 0 while reading'],
    ['metadata change', 'sample.ts: expected unchanged source metadata while reading | received'],
  ])('rejects a %s before parsing the source', (change, diagnostic) => {
    const root = createFixture();
    injectCycle(root, '.', { 'sample.ts': 'export {};\n' });
    const scanner = pathToFileURL(join(ROOT_DIR, 'scripts/lib/import-cycles.ts')).href;
    const probe = `
      import { mock } from 'bun:test';
      import * as fs from 'node:fs';
      import { join } from 'node:path';
      const native = { ...fs };
      const root = ${JSON.stringify(root)};
      const change = ${JSON.stringify(change)};
      const source = join(native.realpathSync.native(root), 'sample.ts');
      let descriptor;
      let read = false;
      function trackSourceDescriptor(path, ...args) {
        const fd = native.openSync(path, ...args);
        if (path === source) descriptor = fd;
        return fd;
      }
      function simulateSourceRead(fd, ...args) {
        if (fd === descriptor) {
          read = true;
          if (change === 'short read') return 0;
        }
        return native.readSync(fd, ...args);
      }
      function simulateSourceMetadata(fd, ...args) {
        const stat = native.fstatSync(fd, ...args);
        if (fd === descriptor && read && change === 'metadata change') {
          stat.mtimeNs = stat.mtimeNs + 1n;
        }
        return stat;
      }
      function fakeSourceFilesystem() {
        return {
          ...native,
          openSync: trackSourceDescriptor,
          readSync: simulateSourceRead,
          fstatSync: simulateSourceMetadata,
        };
      }
      mock.module('node:fs', fakeSourceFilesystem);
      const { scanImportCycles } = await import(${JSON.stringify(scanner)});
      scanImportCycles(['sample.ts'], root);
    `;
    const result = Bun.spawnSync([process.execPath, '-e', probe], {
      cwd: root,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const stderr = result.stderr.toString();
    expect(result.exitCode, stderr).toBe(1);
    expect(stderr).toContain(diagnostic);
  });

  test('reports an oversized source before parsing it', () => {
    const root = createFixture();
    const limit = 4 * 1024 * 1024;
    const contents = `/*${'x'.repeat(limit)}*/`;
    injectCycle(root, 'apps/api/src', { 'oversized.ts': contents });
    expect(() => scanImportCycles(['apps/api'], root)).toThrow(
      `apps/api/src/oversized.ts: expected at most ${limit} bytes | received ${contents.length}`
    );
  });

  test('keeps node_modules and git internals outside the TS/JS scan', async () => {
    const root = createFixture();
    const files = {
      ...TYPE_CYCLE,
      'self.js': "import { self } from './self.js';\nexport { self };\n",
    };
    injectCycle(root, 'apps/api/node_modules/fixture-dependency', files);
    injectCycle(root, 'apps/api/.git', files);
    expectCycleCount(await countCycles(root, ['apps/api']), 0, 'apps/api node_modules and .git');
    expectCheck(
      runCheck(root, 'apps/api'),
      'pass',
      'apps/api with cycles only in node_modules/.git'
    );
  });

  test.each(['.mango/artifacts/tools/staging', '.mango/out/staging'])(
    'excludes repository cache cycles at %s',
    async (path) => {
      const root = createFixture();
      injectCycle(root, path, TYPE_CYCLE);
      expectCycleCount(await countCycles(root, ['.']), 0, `${path} cache cycles`);
      injectCycle(root, 'apps/api/src', TYPE_CYCLE);
      expectCycleCount(
        await countCycles(root, ['apps/api']),
        1,
        'source beside excluded cache cycles'
      );
    }
  );

  test('ignores witness-like source comments in cycle diagnostics', async () => {
    const root = createFixture();
    injectCycle(root, 'apps/api', {
      ...VALUE_CYCLE,
      'a.ts':
        "import { b } from './b'; // This import resolves to bogus.ts\n" +
        '// ... which imports spoof.ts\n' +
        '// ... which imports bogus.ts\n' +
        'export const a = () => b();\n',
    });
    expectCycleCount(await countCycles(root, ['apps/api']), 1, 'apps/api witness-like comments');
  });

  test('reports an independent scripts cycle even while all workspace graphs are clean', async () => {
    const root = createFixture();
    injectCycle(root, 'scripts', VALUE_CYCLE);
    expectCycleCount(
      await countCycles(root, [...WORKSPACES, 'scripts']),
      1,
      'scripts cycle beside clean workspaces'
    );
  });

  test('counts branching cycles through tsconfig aliases', async () => {
    const root = createFixture();
    writeFileSync(
      join(root, 'apps/api/tsconfig.json'),
      JSON.stringify({
        compilerOptions: { baseUrl: '.', paths: { '@cycle/*': ['./src/*'] } },
      })
    );
    injectCycle(root, 'apps/api/src', {
      'a.ts':
        "import { b } from '@cycle/b'; import { c } from '@cycle/c'; export const a = () => [b(), c()];\n",
      'b.ts': "import { a } from '@cycle/a'; export const b = () => a();\n",
      'c.ts': "import { a } from '@cycle/a'; export const c = () => a();\n",
    });
    expectCycleCount(await countCycles(root, ['apps/api']), 2, 'apps/api tsconfig alias cycles');
  });

  test('accepts a single file root and reports the actual import location', async () => {
    const root = createFixture();
    injectCycle(root, 'apps/api/src', {
      'a.ts': "// heading\n\nimport type { B } from './b';\nexport type A = { b?: B };\n",
      'b.ts': TYPE_CYCLE['b.ts'],
    });
    const result = await runCapture(createImportCycleCommand(['apps/api/src/a.ts']), { cwd: root });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(/apps\/api\/src\/a\.ts:3:\d+ import\/no-cycle/);
    expect(result.stderr).toContain('apps/api/src/b.ts');
  });

  test('names a missing root and the expected shape instead of a bare realpath ENOENT', async () => {
    const root = createFixture();
    const result = await runCapture(createImportCycleCommand(['apps/missing-workspace']), {
      cwd: root,
    });
    expect(result.exitCode, 'missing root: expected a failing scanner exit').not.toBe(0);
    // The CLI hands the scanner a root relative to its own base, so on Windows
    // the quoted root is a `..\\..` path that ends in the argument.
    expect(posix(result.stderr)).toMatch(/Invalid cycle root "[^"\n]*apps\/missing-workspace"/);
    expect(posix(result.stderr)).toContain('apps/missing-workspace, ENOENT');
    expect(result.stderr).toContain('expected an existing directory or JS/TS file');
    expect(result.stderr).not.toContain('realpath');
  });

  test('rejects an invalid tsconfig instead of reporting a clean graph', async () => {
    const root = createFixture();
    writeFileSync(join(root, 'apps/api/tsconfig.json'), '{ invalid json');
    const result = await runCapture(createImportCycleCommand(['apps/api']), { cwd: root });
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain('Cannot read');
    expect(posix(result.stderr)).toContain('apps/api/tsconfig.json');
  });

  test('cycle scanner rejects malformed source with its location and parse error', async () => {
    const root = createFixture();
    injectCycle(root, 'apps/api/src', { 'malformed.ts': 'export const n = ;\n' });
    const result = await runCapture(createImportCycleCommand(['apps/api']), { cwd: root });
    expect(result.exitCode, 'malformed.ts: expected a failing scanner exit').not.toBe(0);
    expect(posix(result.stderr)).toContain('apps/api/src/malformed.ts:1:18');
    expect(result.stderr).toContain('Expression expected');
  });

  // Each prefix makes the compiler's token reader skip what follows it.
  test.each([
    ['a regex with a backtick', "export const tick = /`/;\nexport * from './b';\n"],
    ['a regex with a comment opener', "export const open = /\\/*/;\nexport * from './b';\n"],
    ['JSX text with a backtick', "export const p = <p>a ` b</p>;\nexport * from './b';\n"],
    ['a deferred import', "import defer * as b from './b';\nexport { b };\n"],
  ])('finds a cycle through an import after %s', (name, source) => {
    const root = createFixture();
    injectCycle(root, 'apps/api/src', { 'a.tsx': source, 'b.ts': "import './a';\n" });
    expect(
      scanImportCycles(['apps/api'], root).map(({ files }) => files),
      `(import cycles): expected the a.tsx and b.ts cycle after ${name}`
    ).toEqual([['apps/api/src/a.tsx', 'apps/api/src/b.ts', 'apps/api/src/a.tsx']]);
  });

  test.each([
    ['block comments', `import${'/**/'.repeat(20_000)}'./b';\n`],
    ['line comments', `import${'//\n'.repeat(20_000)}'./b';\n`],
    ['angle brackets', `import './b';\n// import<${'><'.repeat(20_000)}\n`],
  ])('reads a file with many %s after "import" in linear time', (_name, source) => {
    const root = createFixture();
    injectCycle(root, 'apps/api/src', { 'a.ts': source, 'b.ts': 'export const b = 1;\n' });
    const started = performance.now();
    expect(scanImportCycles(['apps/api'], root)).toEqual([]);
    expect(performance.now() - started, 'expected under 1000 ms').toBeLessThan(1000);
  });

  test('cycle scanner ignores import-like text inside a regular expression', async () => {
    const root = createFixture();
    injectCycle(root, 'apps/api/src', {
      'self.ts': 'export const pattern = /import(".\\/self")/;\n',
    });
    const result = await runCapture(createImportCycleCommand(['apps/api']), { cwd: root });
    expect(result.exitCode, `regex literal: expected no cycle | received ${result.stderr}`).toBe(0);
    expect(result.stdout).toContain('Found 0 import cycles.');
  });

  test('keeps every cycle beyond the default twenty-diagnostic limit', async () => {
    const root = createFixture();
    for (let index = 0; index < 12; index++) {
      injectCycle(root, `apps/api/src/cycle-${index}`, TYPE_CYCLE);
    }
    expectCycleCount(await countCycles(root, ['apps/api']), 12, 'apps/api cycle-0..cycle-11');
  });

  test.each(['canonical', 'alias'])(
    'counts a cycle through package exports once from a %s parent',
    async (spelling) => {
      const parent = mkdtempSync(join(tmpdir(), 'mango-import-cycles-parent-'));
      fixtures.push(parent);
      const alias = `${parent}-alias`;
      if (spelling === 'alias') {
        symlinkSync(parent, alias, 'junction');
        fixtures.push(alias);
      }
      const root = createFixture(spelling === 'alias' ? alias : parent);
      const api = JSON.parse(readText('apps/api/package.json'));
      api.exports = { '.': './a.ts' };
      writeFileSync(join(root, 'apps/api/package.json'), JSON.stringify(api));
      mkdirSync(join(root, 'apps/shared/src/library'));
      mkdirSync(join(root, 'node_modules/@mangostudio'));
      for (const name of ['api', 'shared']) {
        symlinkSync(
          join(root, `apps/${name}`),
          join(root, `node_modules/@mangostudio/${name}`),
          'junction'
        );
      }
      injectCycle(root, 'apps/api', {
        'a.ts': "import { b } from '@mangostudio/shared/library'; export const a = () => b();\n",
      });
      injectCycle(root, 'apps/shared/src/library', {
        'index.ts': "import { a } from '@mangostudio/api'; export const b = () => a();\n",
      });
      expectCycleCount(
        await countCycles(root, ['apps/api', 'apps/shared']),
        1,
        'api <-> shared package exports'
      );
    }
  );
});
