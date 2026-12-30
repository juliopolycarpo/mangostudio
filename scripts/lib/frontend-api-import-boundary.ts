import { readFileSync } from 'node:fs';

import { ROOT_DIR } from './config';
import { collectModuleSpecifiers, decodeEscapes } from './import-specifiers';
import { listFrontendBoundaryPaths } from './source-scan-paths';

const PARITY_TEST =
  'apps/frontend/tests/unit/features/generation/external-turn-live-vs-reload.test.ts';
const API_INTERNAL_PREFIX = '@mangostudio/api/internal/';

/**
 * Keep frontend runtime imports out of hub internals, except the test comparing
 * the live reducer with the real hub transcript. Covers deferred imports that
 * The source guard also covers literal loaders and ignores erased type-only imports.
 * Transparent expression wrappers preserve the same literal dependency edge;
 * generated directories are excluded only at the frontend workspace root.
 *
 * @example
 * assertFrontendApiImportBoundary(); // Checks the repository's frontend files.
 */
export function assertFrontendApiImportBoundary(rootDir: string = ROOT_DIR): void {
  const paths = listFrontendBoundaryPaths(rootDir);
  if (paths.length === 0) {
    throw new Error(
      `Expected frontend JavaScript or TypeScript source files in ${rootDir}/apps/frontend.`
    );
  }
  const violations = paths
    .filter((path) => path !== PARITY_TEST)
    .flatMap((path) => {
      const source = readFileSync(`${rootDir}/${path}`, 'utf8');
      if (!decodeEscapes(source).includes(API_INTERNAL_PREFIX)) return [];
      return collectModuleSpecifiers(source, path)
        .filter(({ text, typeOnly }) => !typeOnly && text.startsWith(API_INTERNAL_PREFIX))
        .map(({ text, line, column }) => `  - ${path}:${line}:${column} (${text})`);
    });
  if (violations.length === 0) return;

  throw new Error(
    `Frontend value imports of ${API_INTERNAL_PREFIX}* are allowed only in ${PARITY_TEST} ` +
      `to compare the live reducer with the real hub transcript. Use shared contracts or Eden root API types elsewhere.\n${violations.join(
        '\n'
      )}`
  );
}
