import { beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  assertTrimmedFeaturesUnused,
  findTrimmedFeatureUses,
  trimmedHubFeatures,
} from '../lib/hub-trim';
import { useScratchDirs } from './support/scratch-dirs';

const makeSuiteDir = useScratchDirs('all');

describe('trimmedHubFeatures', () => {
  test('keeps native calls on Windows only, where the hub reads process times through kernel32', () => {
    const linux = trimmedHubFeatures('linux-x64');
    const windows = trimmedHubFeatures('windows-arm64');

    expect(linux).toContain('ffi');
    expect(windows).not.toContain('ffi');
    expect(linux.filter((feature) => !windows.includes(feature))).toEqual(['ffi', 'native-addons']);
  });

  test.each(['sqlite', 'archive', 'secrets', 'temporal'] as const)(
    'never removes %s, which the hub uses',
    (feature) => {
      expect(trimmedHubFeatures('linux-x64')).not.toContain(feature);
    }
  );
});

describe('findTrimmedFeatureUses', () => {
  test.each([
    ['// ../my dir/node_modules/elysia/a.mjs', '../my dir/node_modules/elysia/a.mjs'],
    ['/* ../ação/src/used.ts */', '../ação/src/used.ts'],
    ['  // src/o (1)/used.ts', 'src/o (1)/used.ts'],
  ])('attributes the code under %s to that module', (comment, module) => {
    expect(findTrimmedFeatureUses(`${comment}\nBun.sql\`x\`;`, ['sql'])[0]?.module).toBe(module);
  });

  test('reads only the comments that name a bundled input as modules', () => {
    const bundle = '// node_modules/elysia/a.mjs\n// see ./config.ts\neval(source);';
    expect(findTrimmedFeatureUses(bundle, ['interpreter'], ['node_modules/elysia/a.mjs'])).toEqual(
      []
    );
  });

  test('matches a comment to an input named with backslashes', () => {
    expect(
      findTrimmedFeatureUses('// src/a.ts\nBun.sql`x`;', ['sql'], ['src\\a.ts'])[0]?.module
    ).toBe('src/a.ts');
  });

  test('says the module comments are missing when the bundle has none', () => {
    expect(() => findTrimmedFeatureUses('eval(source);', ['interpreter'])).toThrow(
      'module comments missing'
    );
  });

  test.each([
    ['sql', 'Bun.sql`select 1`;'],
    ['sql', 'const db = new Bun["SQL"](url);'],
    ['sql', 'var { file, SQL } = globalThis.Bun;'],
    ['sql', "import { sql } from 'bun';"],
    ['shell', 'await Bun.$`ls`;'],
    ['shell', 'var { $ } = globalThis.Bun;'],
    ['shell', 'var { $: shell, file } = globalThis.Bun;'],
    ['redis', 'Bun?.redis.get("k");'],
    ['redis', 'new RedisClient(url);'],
    ['bundler', 'await Bun.build(config);'],
    ['ffi', 'const { dlopen } = await import("bun:ffi");'],
    ['ffi', 'import { dlopen } from "bun:ffi";'],
    ['ffi', 'process.getBuiltinModule("bun:ffi");'],
    ['inspector', 'var inspector = __require("node:inspector");'],
    ['profiler', 'import v8 from "v8";'],
    ['native-addons', 'process.dlopen(module, path);'],
    ['native-addons', 'module.exports = require("./binding.node");'],
    ['webassembly', 'await WebAssembly.instantiate(bytes);'],
    ['intl-segmenter', 'new Intl.Segmenter("en");'],
    ['s3', 'fetch("s3://bucket/key");'],
    ['html-rewriter', 'new HTMLRewriter().transform(page);'],
    ['interpreter', 'const add = new Function("a", "b", "return a + b");'],
    ['interpreter', 'return new globalThis.Function(...args);'],
    ['interpreter', 'return Function("d", source)(d);'],
    ['interpreter', 'eval(source);'],
    ['interpreter', 'const F = Function;'],
    ['interpreter', 'const run = globalThis.eval;'],
    ['interpreter', 'new Worker(source, { eval: true });'],
  ] as const)('reports %s for: %s', (feature, line) => {
    expect(findTrimmedFeatureUses(`// src/used.ts\n${line}`, [feature])).toEqual([
      { feature, module: 'src/used.ts', line },
    ]);
  });

  test.each([
    ['shell', 'const pattern = new RegExp(`^x$`);'],
    ['shell', 'Bun.$weird();'],
    ['sql', 'db.sql(query); const { sql } = kysely;'],
    ['sql', 'Bun.sqlite;'],
    ['bundler', 'Bun.buildInfo; builder.build();'],
    ['image', 'const { Image } = window;'],
    ['ffi', 'console.log("bun:ffi is not loaded");'],
    ['profiler', 'import x from "v8-tools";'],
    ['interpreter', 'function Function(args) {} type.Function([]); fn.function(args);'],
    ['interpreter', 'canEvaluate(); regexp.eval(); value instanceof Function;'],
    ['interpreter', 'if (kind === Function) return; const type = Functional;'],
  ] as const)('does not report %s for: %s', (feature, line) => {
    expect(findTrimmedFeatureUses(`// src/used.ts\n${line}`, [feature])).toEqual([]);
  });

  test('reads a destructuring the bundler prints over several lines', () => {
    const bundle = '// src/a.ts\nvar {\n  file,\n  SQL,\n  write\n} = globalThis.Bun;';

    expect(findTrimmedFeatureUses(bundle, ['sql'])).toEqual([
      { feature: 'sql', module: 'src/a.ts', line: 'var {' },
    ]);
  });

  test('names the module each use came from', () => {
    const bundle = [
      '// ../../node_modules/.bun/a@1.0.0/node_modules/a/index.js',
      'Bun.sql`x`;',
      '',
      '// src/b.ts',
      '// a plain comment',
      'Bun.sql`y`;',
    ].join('\n');

    expect(findTrimmedFeatureUses(bundle, ['sql']).map(({ module }) => module)).toEqual([
      '../../node_modules/.bun/a@1.0.0/node_modules/a/index.js',
      'src/b.ts',
    ]);
  });

  test('lets the packages the Elysia build captures keep their code generators', () => {
    const generator = 'return new Function(source);';
    const bundle = ['elysia', 'typebox', 'exact-mirror', 'elysia-lookalike']
      .map(
        (name) =>
          `// ../../node_modules/.bun/${name}@1.0.0/node_modules/${name}/index.mjs\n${generator}`
      )
      .join('\n');

    expect(findTrimmedFeatureUses(bundle, ['interpreter']).map(({ module }) => module)).toEqual([
      '../../node_modules/.bun/elysia-lookalike@1.0.0/node_modules/elysia-lookalike/index.mjs',
    ]);
  });

  test('refuses a feature it has no names for', () => {
    expect(() => findTrimmedFeatureUses('', ['sqlite'])).toThrow(
      'hub trim: expected features listed in TRIMMED_HUB_FEATURES | received: sqlite'
    );
  });
});

describe('assertTrimmedFeaturesUnused', () => {
  let work: string;
  let entry: string;

  beforeAll(() => {
    work = makeSuiteDir('hub-trim-');
    entry = join(work, 'entry.ts');
    writeFileSync(
      entry,
      [
        "import { SQL } from 'bun';",
        "export const load = async () => { if (process.platform === 'win32') return import('bun:ffi'); };",
        'console.log(typeof SQL, load);',
        '',
      ].join('\n')
    );
  });

  const config = (
    remove: Bun.Build.TrimFeature[],
    platform = 'linux',
    minify = true
  ): Bun.BuildConfig => ({
    entrypoints: [entry],
    target: 'bun',
    minify,
    define: { 'process.platform': JSON.stringify(platform) },
    compile: { aot: true, outfile: join(work, 'never-written'), trim: { remove } },
  });

  test('fails with the feature, the module and the line, even when the hub is minified', async () => {
    await expect(assertTrimmedFeaturesUnused(config(['sql', 'redis']))).rejects.toThrow(
      /received:\n {2}sql: \S*entry\.ts: .*SQL/
    );
  });

  test('names the module when its path holds a space and an accent', async () => {
    const directory = join(work, 'my ação');
    mkdirSync(directory);
    const spaced = join(directory, 'spaced entry.ts');
    writeFileSync(spaced, "import { SQL } from 'bun';\nconsole.log(typeof SQL);\n");

    await expect(
      assertTrimmedFeaturesUnused({ ...config(['sql']), entrypoints: [spaced] })
    ).rejects.toThrow(/received:\n {2}sql: [^\n]*my ação\/spaced entry\.ts: .*SQL/);
  });

  test('accepts a branch only another platform runs', async () => {
    await assertTrimmedFeaturesUnused(config(['ffi']));
    await expect(assertTrimmedFeaturesUnused(config(['ffi'], 'win32'))).rejects.toThrow('ffi: ');
  });

  test('has nothing to check when the compile removes nothing', async () => {
    await assertTrimmedFeaturesUnused({ ...config([]), entrypoints: [join(work, 'missing.ts')] });
  });

  test('reports a program that does not bundle', async () => {
    await expect(
      assertTrimmedFeaturesUnused({ ...config(['sql']), entrypoints: [join(work, 'missing.ts')] })
    ).rejects.toThrow('hub trim: expected the hub to bundle | received: ');
  });
});
