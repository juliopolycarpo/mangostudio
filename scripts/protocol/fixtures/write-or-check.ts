/** The shared ending of the fixture generators: write the corpus, or with `--check` compare it. */

import { join } from 'node:path';

import { ROOT_DIR } from '../../lib/config';

/**
 * Writes `document` to `spec/fixtures/1/<name>.json`. With `--check` nothing is
 * written, and a file that differs is reported with the command that regenerates
 * it. Returns the process exit code.
 *
 * @example
 * process.exitCode = await writeOrCheckFixture('chunks', document, '15 cases');
 */
export async function writeOrCheckFixture(
  name: string,
  document: unknown,
  summary: string,
  { check = process.argv.includes('--check'), rootDir = ROOT_DIR } = {}
): Promise<number> {
  const path = `spec/fixtures/1/${name}.json`;
  const output = Bun.file(join(rootDir, path));
  const text = `${JSON.stringify(document, null, 2)}\n`;
  if (!check) {
    await output.write(text);
    console.log(`wrote ${path} (${summary})`);
    return 0;
  }
  const current = await output.text().catch(() => '');
  if (current !== text) {
    console.error(`${path} is stale; run bun ./scripts/protocol/fixtures/generate-${name}.ts`);
    return 1;
  }
  console.log(`${name}.json is up to date`);
  return 0;
}
