import { afterEach, describe, expect, it } from 'bun:test';
import { rmSync } from 'node:fs';
import { join } from 'node:path';

import ts from '@typescript/typescript6';

import { ROOT_DIR } from '../lib/config';
import { listCheckoutFiles } from '../lib/git';
import { assertNoSharedRootImports } from '../lib/shared-root-import-boundary';
import {
  createSourceTree,
  removeSourceTrees,
  transparentLoaderForms,
  writeSource,
} from './support/boundary-fixtures';

const SHARED_ROOT = '@mangostudio/shared';
const MESSAGE = 'Use a bounded-context entrypoint';

/** The guard inventories through Git, so its fixtures are checkouts. */
const createCheckout = (path: string, source: string): string =>
  createSourceTree(path, source, { git: true });

/** The message `assertNoSharedRootImports` throws for one fixture source. */
function failureMessage(path: string, source: string): string {
  const root = createCheckout(path, source);
  try {
    assertNoSharedRootImports(root);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error(`expected a shared root failure | received: no failure for ${path}`);
}

afterEach(removeSourceTrees);

describe('shared root check guard', () => {
  it('names the file, line, import and allowed alternative in its failure', () => {
    expect(
      failureMessage(
        'apps/api/src/forbidden.ts',
        `\nimport type { AgentId } from '${SHARED_ROOT}';`
      )
    ).toBe(
      'Unexpected shared root importer(s):\n' +
        `apps/api/src/forbidden.ts:2:30: "${SHARED_ROOT}"\n` +
        'Use a bounded-context entrypoint such as @mangostudio/shared/agents. The private shared root export was removed; type-only imports must also use a subpath.'
    );
  });

  it.each(transparentLoaderForms(SHARED_ROOT))(
    'rejects transparent literal loader syntax: %s',
    (source) => {
      expect(ts.transpileModule(source, { reportDiagnostics: true }).diagnostics ?? []).toEqual([]);
      const root = createCheckout('apps/frontend/src/forbidden.ts', source);
      expect(() => assertNoSharedRootImports(root)).toThrow('apps/frontend/src/forbidden.ts:1:');
    }
  );

  it('allows transparent bounded imports and unrelated loader methods', () => {
    const root = createCheckout(
      'apps/frontend/src/allowed.ts',
      `require(('@mangostudio/shared/agents' as const)); (loader.require as typeof require)('${SHARED_ROOT}');`
    );
    expect(() => assertNoSharedRootImports(root)).not.toThrow();
  });

  it.each(['@mangostudio/shared/agents', '@mangostudio/shared/errors'])(
    'allows the retained subpath %s',
    (specifier) => {
      const root = createCheckout(
        'apps/api/src/allowed.ts',
        `import type { AgentId } from '${specifier}';`
      );
      expect(() => assertNoSharedRootImports(root)).not.toThrow();
    }
  );

  it('does not treat a computed template prefix as a literal root import', () => {
    const root = createCheckout(
      'apps/api/src/computed.ts',
      'const shared = import(`@mangostudio/shared$' + '{suffix}`);'
    );
    expect(() => assertNoSharedRootImports(root)).not.toThrow();
  });

  it.each([
    `import { AgentId } from '${SHARED_ROOT}';`,
    `import type { AgentId } from '${SHARED_ROOT}';`,
    `import { type AgentId } from '${SHARED_ROOT}';`,
    `import shared from '${SHARED_ROOT}';`,
    `import * as shared from '${SHARED_ROOT}';`,
    `import '${SHARED_ROOT}';`,
    `import {} from '${SHARED_ROOT}';`,
    `export { AgentId } from '${SHARED_ROOT}';`,
    `export type { AgentId } from '${SHARED_ROOT}';`,
    `export * from '${SHARED_ROOT}';`,
    `export type * from '${SHARED_ROOT}';`,
    `export {} from '${SHARED_ROOT}';`,
    `const shared = import('${SHARED_ROOT}');`,
    `const shared = import(\`${SHARED_ROOT}\`);`,
    `const shared = require('${SHARED_ROOT}');`,
    `const shared = require(\`${SHARED_ROOT}\`);`,
    `const shared = module.require('${SHARED_ROOT}');`,
    `const shared = module['require']('${SHARED_ROOT}');`,
    `const shared = module[\`require\`]('${SHARED_ROOT}');`,
    `const shared = module.require(\`${SHARED_ROOT}\`);`,
    `import shared = require('${SHARED_ROOT}');`,
    `import type shared = require('${SHARED_ROOT}');`,
    `type AgentId = import('${SHARED_ROOT}').AgentId;`,
    `type Shared = typeof import('${SHARED_ROOT}');`,
    "import { AgentId } from '@mangostudio/\\u0073hared';",
    "import { AgentId } from '@mangostudio/\\u{73}hared';",
    "import { AgentId } from '@mangostudio/\\x73hared';",
    "import { AgentId } from '@mangostudio\\/shared';",
    "import { AgentId } from '@mango\\\nstudio/shared';",
  ])('rejects the private literal root: %s', (source) => {
    const root = createCheckout('apps/api/src/forbidden.ts', source);
    expect(() => assertNoSharedRootImports(root)).toThrow('apps/api/src/forbidden.ts:1:');
    expect(() => assertNoSharedRootImports(root)).toThrow(`"${SHARED_ROOT}"`);
    expect(() => assertNoSharedRootImports(root)).toThrow(MESSAGE);
  });

  it.each([
    'apps/api/src/forbidden.ts',
    'apps/api/tests/unit/forbidden.test.ts',
    'apps/frontend/src/forbidden.tsx',
    'apps/frontend/src/hooks/use-i18n.tsx',
    'apps/frontend/tests/unit/forbidden.test.ts',
    'apps/frontend/tests/unit/features/generation/external-turn-live-vs-reload.test.ts',
    'apps/frontend/build.ts',
    'apps/frontend/src/lib/locale-dictionaries.ts',
    'apps/shared/src/forbidden.ts',
    'apps/shared/tests/unit/forbidden.test.ts',
    'packages/protocol/src/forbidden.ts',
    'scripts/forbidden.ts',
    'tests/browser-smoke/forbidden.spec.ts',
    '.claude/hooks/forbidden.mjs',
    'tooling/forbidden.cjs',
  ])('inventories tracked and unignored source in %s', (path) => {
    const root = createCheckout(path, `const shared = module.require('${SHARED_ROOT}');`);
    expect(() => assertNoSharedRootImports(root)).toThrow(path);
  });

  it.each(['js', 'jsx', 'ts', 'tsx', 'mjs', 'cjs', 'mts', 'cts'])(
    'covers the .%s source extension',
    (extension) => {
      const root = createCheckout(`tooling/forbidden.${extension}`, `import '${SHARED_ROOT}';`);
      expect(() => assertNoSharedRootImports(root)).toThrow(`tooling/forbidden.${extension}`);
    }
  );

  it('normalizes native path separators and reports all import positions', () => {
    const root = createCheckout(
      'apps\\api\\src\\bad name.ts',
      `import '${SHARED_ROOT}';\nconst shared = require('${SHARED_ROOT}');`
    );
    expect(() => assertNoSharedRootImports(root)).toThrow('apps/api/src/bad name.ts:1:8');
    expect(() => assertNoSharedRootImports(root)).toThrow('apps/api/src/bad name.ts:2:24');
  });

  it('allows bounded subpaths, comments, strings, and unrelated require methods', () => {
    const root = createCheckout(
      'scripts/allowed.ts',
      `// import '${SHARED_ROOT}';\nconst example = "import '${SHARED_ROOT}';";\nimport type { AgentId } from '@mangostudio/shared/agents';\nexport * from '@mangostudio/shared/errors';\nconst other = loader.require('${SHARED_ROOT}');`
    );
    expect(() => assertNoSharedRootImports(root)).not.toThrow();
  });

  it('ignores untracked output and dependencies according to Git', () => {
    const root = createCheckout('scripts/allowed.ts', 'export {};');
    writeSource(root, '.gitignore', 'node_modules/\ndist/\n.mango/\n');
    for (const path of ['node_modules/ignored.js', 'dist/ignored.js', '.mango/ignored.js']) {
      writeSource(root, path, `import '${SHARED_ROOT}';`);
    }
    expect(() => assertNoSharedRootImports(root)).not.toThrow();
  });

  it('still covers ignored paths once they are tracked', () => {
    const root = createCheckout('scripts/tracked.ts', `import '${SHARED_ROOT}';`);
    writeSource(root, '.gitignore', 'scripts/\n');
    const result = Bun.spawnSync(['git', 'add', '--force', 'scripts/tracked.ts'], { cwd: root });
    expect(result.exitCode).toBe(0);
    expect(() => assertNoSharedRootImports(root)).toThrow('scripts/tracked.ts');
  });

  it('skips a tracked source file deleted from the working tree', () => {
    const root = createCheckout('scripts/deleted.ts', `import '${SHARED_ROOT}';`);
    const result = Bun.spawnSync(['git', 'add', 'scripts/deleted.ts'], { cwd: root });
    expect(result.exitCode).toBe(0);
    rmSync(join(root, 'scripts/deleted.ts'));
    writeSource(root, 'scripts/allowed.ts', 'export {};');
    expect(() => assertNoSharedRootImports(root)).not.toThrow();
  });

  it('rejects a missing inventory instead of silently passing', () => {
    const root = createCheckout('README.md', 'fixture');
    expect(() => assertNoSharedRootImports(root)).toThrow('Empty source inventory');
    expect(() => assertNoSharedRootImports(root)).toThrow('expected tracked or unignored');
  });

  it('explains an invalid checkout with its value and expected shape', () => {
    const root = createCheckout('scripts/allowed.ts', 'export {};');
    rmSync(join(root, '.git'), { recursive: true, force: true });
    expect(() => assertNoSharedRootImports(root)).toThrow(JSON.stringify(root));
    expect(() => assertNoSharedRootImports(root)).toThrow('expected a Git checkout');
  });

  it('explains a missing checkout with its value and expected shape', () => {
    const root = createCheckout('scripts/allowed.ts', 'export {};');
    rmSync(root, { recursive: true, force: true });
    expect(() => assertNoSharedRootImports(root)).toThrow(JSON.stringify(root));
    expect(() => assertNoSharedRootImports(root)).toThrow('expected a Git checkout');
  });

  it('checks the actual source inventory after the migration', () => {
    const paths = listCheckoutFiles(ROOT_DIR).filter((path) =>
      /\.(?:[cm]?[jt]s|[jt]sx)$/.test(path)
    );
    expect(paths.length).toBeGreaterThan(2_500);
    expect(() => assertNoSharedRootImports()).not.toThrow();
  }, 30_000);
});
