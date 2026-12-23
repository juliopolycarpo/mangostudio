#!/usr/bin/env bun

/**
 * Compiles one hub from a `Bun.build` config given as JSON in its first argument.
 *
 * `scripts/build.ts` runs this as a child process instead of calling `Bun.build` itself: Bun reports
 * an `--aot-order` file it cannot use on the process's stderr and nowhere in `BuildOutput.logs`, and
 * the build has to see that line (`aotOrderWarning` in `lib/aot-order.ts`).
 */

import { assertTrimmedFeaturesUnused } from './lib/hub-trim';

const [serialized] = process.argv.slice(2);
if (!serialized) throw new Error('compile-hub: expected a JSON build config | received: nothing');
const config = JSON.parse(serialized) as Bun.BuildConfig;

try {
  await assertTrimmedFeaturesUnused(config);
  const result = await Bun.build({ ...config, throw: false });
  for (const log of result.logs) console.error(Bun.inspect(log));
  process.exitCode = result.success ? 0 : 1;
} catch (caught) {
  console.error(caught instanceof Error ? caught.message : String(caught));
  process.exitCode = 1;
}
