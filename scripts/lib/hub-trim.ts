/**
 * Bun features the compiled hub leaves out, and the build-time proof that it does not use them.
 *
 * `--trim` drops a feature only when the compiler can prove that no code reaches it. One computed
 * lookup on a built-in object (`new globalThis[name]()` in `jose`, for example) makes every feature
 * look reachable, so the hub used to carry the bundler, the image codecs and the database clients.
 * `compile.trim.remove` drops them regardless, and a call to a removed feature then throws
 * `ERR_FEATURE_REMOVED` at run time. {@link assertTrimmedFeaturesUnused} moves that failure to the
 * build: it scans the bundled program, dependencies included, for each feature's API names.
 */

import { escapeRegExp } from './escape-reg-exp';
import type { ReleasePlatformId } from './release-targets';

/** How a program names one feature. */
interface TrimmedFeature {
  readonly feature: Bun.Build.TrimFeature;
  /** Members of the `Bun` object, read as `Bun.x`, `Bun['x']` or destructured from it. */
  readonly bunMembers?: readonly string[];
  /** Modules, without the `node:` prefix. */
  readonly modules?: readonly string[];
  /** Any other spelling. */
  readonly pattern?: RegExp;
  /** Modules that name the feature and work without it. */
  readonly toleratedIn?: RegExp;
}

/**
 * Only features that save at least 100 KB each on linux-x64 are listed: a name here is something
 * a dependency upgrade can collide with, so it has to pay for that.
 */
const TRIMMED_HUB_FEATURES: readonly TrimmedFeature[] = [
  { feature: 'bundler', bunMembers: ['build', 'Transpiler'] },
  { feature: 'intl-segmenter', pattern: /\bSegmenter\b/ },
  { feature: 'webassembly', modules: ['wasi'], pattern: /\bWebAssembly\b|\.wasm\b/ },
  { feature: 'image', bunMembers: ['Image'], pattern: /\.image\(\)/ },
  { feature: 'inspector', modules: ['inspector', 'inspector/promises'] },
  {
    feature: 'profiler',
    bunMembers: ['generateHeapSnapshot'],
    modules: ['bun:jsc', 'v8'],
    pattern: /\bwriteHeapSnapshot\b/,
  },
  { feature: 'shell', bunMembers: ['$'], pattern: /\bShellError\b/ },
  { feature: 'redis', bunMembers: ['redis'], pattern: /\bRedisClient\b/ },
  { feature: 'sql', bunMembers: ['sql', 'SQL'] },
  { feature: 's3', bunMembers: ['s3'], pattern: /\bS3Client\b|["'`]s3:\/\// },
  { feature: 'http3', modules: ['quic'], pattern: /\bhttp3\b/i },
  { feature: 'html-rewriter', pattern: /\bHTMLRewriter\b/ },
  { feature: 'webview', pattern: /\bWebView\b/ },
  { feature: 'plugin', bunMembers: ['plugin'] },
  { feature: 'ffi', modules: ['bun:ffi'] },
  { feature: 'native-addons', pattern: /\bprocess\.dlopen\b|\.node["'`]/ },
  {
    // The machine code an AOT hub runs needs no interpreter; code built from a string does. Elysia's
    // build plugin captures the route handlers and validators these three packages would generate,
    // and TypeBox falls back to checking a schema without generated code.
    feature: 'interpreter',
    pattern:
      /\bnew\s+(?:globalThis\s*\.\s*)?Function\s*\(|(?<![\w$.]|\bfunction\s)(?:Function|eval)\s*\(|(?<![=!<>])=\s*(?:globalThis\s*\.\s*)?(?:Function|eval)\s*[;,)\n]|\beval\s*:\s*true\b/,
    // Zod probes for generated code and falls back too. The Anthropic SDK's grep tool, which starts a
    // worker from a string, is bundled and never called.
    toleratedIn:
      /(?:^|\/)node_modules\/(?:(?:elysia|typebox|exact-mirror|zod)\/|@anthropic-ai\/sdk\/tools\/agent-toolset\/)/,
  },
];

/** Features the Windows hub needs: `apps/api/src/lib/windows-process-times.ts` calls `kernel32`. */
const WINDOWS_FEATURES: ReadonlySet<Bun.Build.TrimFeature> = new Set(['ffi', 'native-addons']);

/**
 * The features to remove from the hub of one release platform.
 * @example trimmedHubFeatures('linux-x64').includes('ffi') // true
 */
export function trimmedHubFeatures(platform: ReleasePlatformId): Bun.Build.TrimFeature[] {
  const names = TRIMMED_HUB_FEATURES.map(({ feature }) => feature);
  return platform.startsWith('windows')
    ? names.filter((feature) => !WINDOWS_FEATURES.has(feature))
    : names;
}

/** `\b` does not hold next to `$`, so member names are bounded by what an identifier may contain. */
const NOT_IDENTIFIER_BEFORE = '(?<![\\w$])';
const NOT_IDENTIFIER_AFTER = '(?![\\w$])';

function usagePatterns(feature: TrimmedFeature): RegExp[] {
  const patterns: RegExp[] = [];
  if (feature.bunMembers) {
    const names = `(?:${feature.bunMembers.map(escapeRegExp).join('|')})`;
    const name = `${NOT_IDENTIFIER_BEFORE}${names}${NOT_IDENTIFIER_AFTER}`;
    patterns.push(
      new RegExp(`\\bBun\\s*(?:\\?\\.|\\.)\\s*${names}${NOT_IDENTIFIER_AFTER}`),
      new RegExp(`\\bBun\\s*(?:\\?\\.)?\\[\\s*["'\`]${names}["'\`]\\s*\\]`),
      // `import { x } from 'bun'` reaches the bundle as a destructured `globalThis.Bun`.
      new RegExp(`\\{[^{}]*${name}[^{}]*\\}\\s*=\\s*(?:globalThis\\.)?Bun\\b`),
      new RegExp(`\\{[^{}]*${name}[^{}]*\\}\\s*from\\s*["']bun["']`)
    );
  }
  if (feature.modules) {
    const names = feature.modules.map(escapeRegExp).join('|');
    // `__require` and `createRequire(...)` results count too, so `require` has no left boundary.
    patterns.push(
      new RegExp(
        `(?:\\bfrom|\\bimport|require\\w*\\(|\\bgetBuiltinModule\\()\\s*\\(?\\s*["'](?:node:)?(?:${names})["']`
      )
    );
  }
  if (feature.pattern) patterns.push(feature.pattern);
  return patterns;
}

/** One place in the bundled program that names a removed feature. */
interface TrimmedFeatureUse {
  readonly feature: Bun.Build.TrimFeature;
  /** The module the bundler took the line from. */
  readonly module: string;
  readonly line: string;
}

const LINE_PREVIEW_LENGTH = 160;

/**
 * Finds the modules of an unminified bundle that name one of `features`, with the first line that does. Bun starts each module of
 * such a bundle with a `// path/to/module.ts` comment, which is where `module` comes from.
 * `modulePaths` is the bundle's metafile inputs: given them, a comment that names no input is
 * ordinary source text and starts no module.
 * @example findTrimmedFeatureUses("// src/a.ts\nBun.sql`select 1`;", ['sql'])[0]?.module // 'src/a.ts'
 */
export function findTrimmedFeatureUses(
  bundle: string,
  features: readonly Bun.Build.TrimFeature[],
  modulePaths?: Iterable<string>
): TrimmedFeatureUse[] {
  const searched = TRIMMED_HUB_FEATURES.filter(({ feature }) => features.includes(feature)).map(
    (entry) => ({ ...entry, patterns: usagePatterns(entry) })
  );
  const unknown = features.filter((name) => !searched.some(({ feature }) => feature === name));
  if (unknown.length > 0) {
    throw new Error(
      `hub trim: expected features listed in TRIMMED_HUB_FEATURES | received: ${unknown.join(', ')}`
    );
  }

  const uses: TrimmedFeatureUse[] = [];
  for (const { module, source } of bundledModules(bundle, modulePaths)) {
    for (const { feature, patterns, toleratedIn } of searched) {
      if (toleratedIn?.test(module)) continue;
      for (const pattern of patterns) {
        const found = pattern.exec(source);
        if (!found) continue;
        const start = source.lastIndexOf('\n', found.index) + 1;
        const line = source.slice(start, found.index + found[0].length + LINE_PREVIEW_LENGTH);
        uses.push({
          feature,
          module,
          line: line.trimStart().split('\n', 1)[0]?.trimEnd().slice(0, LINE_PREVIEW_LENGTH) ?? '',
        });
        break;
      }
    }
  }
  return uses;
}

/**
 * The comment above a module. A path with a non-ASCII character is written as a block comment, and
 * any path may hold spaces.
 */
const MODULE_COMMENT =
  /^[ \t]*\/(?:\/ (.+\.(?:[cm]?[jt]sx?|json))|\* (.+\.(?:[cm]?[jt]sx?|json)) \*\/)$/gm;

/** Splits an unminified bundle at the comments Bun writes above each module. */
function bundledModules(
  bundle: string,
  modulePaths?: Iterable<string>
): { module: string; source: string }[] {
  const slashed = (path: string) => path.replaceAll('\\', '/');
  const known = modulePaths && new Set(Array.from(modulePaths, slashed));
  const modules: { module: string; source: string }[] = [];
  let module = '(bundle prelude)';
  let start = 0;
  for (const match of bundle.matchAll(MODULE_COMMENT)) {
    const path = match[1] ?? match[2] ?? '';
    if (known && !known.has(slashed(path))) continue;
    modules.push({ module, source: bundle.slice(start, match.index) });
    module = path;
    start = match.index + match[0].length;
  }
  // Without them every line belongs to the prelude, and each tolerated use would be reported there.
  if (modules.length === 0) {
    throw new Error(
      'hub trim: module comments missing; expected a "// <module path>" comment above each bundled ' +
        `module | received: none in ${bundle.length} characters of bundle`
    );
  }
  modules.push({ module, source: bundle.slice(start) });
  return modules;
}

/**
 * Bundles the program `config` compiles, without compiling it, and fails when it names a feature
 * the compile removes.
 * @example await assertTrimmedFeaturesUnused(hubBuildConfig(...))
 */
export async function assertTrimmedFeaturesUnused(config: Bun.BuildConfig): Promise<void> {
  const compile = typeof config.compile === 'object' ? config.compile : undefined;
  const trim = typeof compile?.trim === 'object' ? compile.trim : undefined;
  const features = trim?.remove ?? [];
  if (features.length === 0) return;

  const bundled = await Bun.build({
    ...config,
    compile: undefined,
    // Names and module comments are what the scan reads.
    minify: false,
    sourcemap: 'none',
    metafile: true,
    throw: false,
  } as Bun.BuildConfig);
  const entry = bundled.outputs.find((output) => output.kind === 'entry-point');
  if (!bundled.success || !entry) {
    throw new Error(
      `hub trim: expected the hub to bundle | received: ${bundled.logs.map(String).join('\n') || 'no entry point'}`
    );
  }
  const uses = findTrimmedFeatureUses(
    await entry.text(),
    features,
    Object.keys(bundled.metafile?.inputs ?? {})
  );
  if (uses.length === 0) return;
  const listed = uses.map(({ feature, module, line }) => `  ${feature}: ${module}: ${line}`);
  throw new Error(
    `hub trim: expected no use of the Bun features scripts/lib/hub-trim.ts removes | received:\n${listed.join('\n')}\n` +
      'Stop using the API, or take the feature off TRIMMED_HUB_FEATURES so the hub keeps it.'
  );
}
