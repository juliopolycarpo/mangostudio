#!/usr/bin/env bun

/**
 * Compiles one hub: `compile-hub.ts <Bun.build config as JSON> [Elysia app module]`.
 *
 * With an app module, Elysia's build plugin imports it, compiles its routes and validators, and puts
 * the result in the bundle, so the hub generates no code when it runs. `strip: true` fails the build
 * when a route is not covered.
 *
 * `scripts/build.ts` runs this as a child process instead of calling `Bun.build` itself, for two
 * reasons. Importing the app reads the hub's configuration, which must come from a throwaway home
 * and not from the machine that builds. And Bun reports an `--aot-order` file it cannot use on the
 * process's stderr and nowhere in `BuildOutput.logs`, a line the build has to see
 * (`aotOrderWarning` in `lib/aot-order.ts`).
 */

import { assertTrimmedFeaturesUnused } from './lib/hub-trim';

/** The part of `elysia/plugin/aot/bun` used here. The scripts do not depend on `elysia` themselves. */
interface ElysiaAotModule {
  aot(entry: string, options: { strip: boolean; target: 'bun' }): Bun.BunPlugin;
}

async function elysiaAotPlugin(app: string): Promise<Bun.BunPlugin> {
  // Resolved from the app: the plugin has to be the Elysia copy the app itself imports.
  const plugin = Bun.resolveSync('elysia/plugin/aot/bun', app);
  const { aot } = (await import(plugin)) as ElysiaAotModule;
  return aot(app, { strip: true, target: 'bun' });
}

async function compileHub(serializedConfig: string | undefined, elysiaApp?: string) {
  if (!serializedConfig)
    throw new Error('compile-hub: expected a JSON build config | received: nothing');
  const config = JSON.parse(serializedConfig) as Bun.BuildConfig;
  await assertTrimmedFeaturesUnused(config);
  const plugins = elysiaApp ? [await elysiaAotPlugin(elysiaApp)] : [];
  const result = await Bun.build({ ...config, plugins, throw: false });
  for (const log of result.logs) console.error(Bun.inspect(log));
  return result.success;
}

const [config, elysiaApp] = process.argv.slice(2);
const compiled = await compileHub(config, elysiaApp).catch((caught: unknown) => {
  console.error(caught instanceof Error ? caught.message : String(caught));
  return false;
});
// The imported app can hold timers, so the process does not end by itself.
process.exit(compiled ? 0 : 1);
