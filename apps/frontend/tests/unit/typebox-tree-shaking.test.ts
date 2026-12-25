/**
 * An import of one TypeBox function does not bring the rest of TypeBox.
 *
 * The entry chunk validates with `Value.Check`, and TypeBox does not tell
 * bundlers that its other modules can be dropped. Without the build's plugin
 * they all ride in the first load and nothing fails: the page gets heavier.
 */

import { describe, expect, it } from 'bun:test';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';

import { createTypeBoxTreeShakingPlugin } from '../../build';

const ENTRY = resolve(import.meta.dir, 'typebox-check-entry.ts');
const SOURCE = `
  import Type from 'typebox';
  import Value from 'typebox/value';
  const Email = Type.Object({ email: Type.String({ format: 'email' }) });
  export const answers = [
    Value.Check(Email, { email: 'ana@example.test' }),
    Value.Check(Email, { email: 'not an address' }),
  ];
`;

/** `value/<feature>` directories of TypeBox that reached the bundle, and the bundle's code. */
async function bundleCheck(plugins: Bun.BunPlugin[]) {
  const built = await Bun.build({
    entrypoints: [ENTRY],
    files: { [ENTRY]: SOURCE },
    target: 'browser',
    format: 'cjs',
    minify: true,
    metafile: true,
    plugins,
    throw: true,
  });
  const inputs = Object.values(built.metafile?.outputs ?? {}).flatMap((output) =>
    Object.entries(output.inputs)
  );
  const features = inputs
    .filter(([, { bytesInOutput }]) => bytesInOutput > 0)
    .map(([path]) => /typebox[\\/]build[\\/]value[\\/](\w+)[\\/]/.exec(path)?.[1])
    .filter((feature) => feature !== undefined);
  return { features: [...new Set(features)].sort(), code: await built.outputs[0].text() };
}

describe('TypeBox in the frontend bundle', () => {
  it('carries only the check that is used, and the check still knows its formats', async () => {
    const { features, code } = await bundleCheck([createTypeBoxTreeShakingPlugin()]);
    expect(
      features,
      `typebox/value features in the bundle: expected only check | received ${features.join(', ')}`
    ).toEqual(['check']);

    // Not `import()` of a blob: the coverage report would list it as a source file that is missing.
    const module: { exports: { answers?: boolean[] } } = { exports: {} };
    runInNewContext(code, { module, exports: module.exports, URL, TextEncoder });
    expect([...(module.exports.answers ?? [])]).toEqual([true, false]);
  });

  it('needs the plugin, or TypeBox brings the features nobody calls', async () => {
    // When this fails, TypeBox or Bun drops them unaided and the plugin can go.
    const { features } = await bundleCheck([]);
    expect(features).toContain('convert');
  });
});
