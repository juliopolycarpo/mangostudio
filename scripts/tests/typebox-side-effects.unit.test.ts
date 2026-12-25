/**
 * The frontend build tells the bundler that an unused TypeBox module can be
 * dropped (`createTypeBoxTreeShakingPlugin` in `apps/frontend/build.ts`), which
 * TypeBox does not say in its own `package.json`. That is only safe while no
 * module does work at load that another module relies on, so a TypeBox release
 * that adds a load-time statement fails here and has to be read first.
 */

import { describe, expect, it } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';

import { WORKSPACES } from '../lib/config';
import { loadTimeStatements } from './support/load-time-statements';

/** `Reset()` fills the format table of its own module, so it matters only to code that reads the table. */
const REVIEWED_MODULES = ['format/_registry.mjs'];

const TYPEBOX_BUILD = dirname(Bun.resolveSync('typebox', WORKSPACES.shared.path));

describe('TypeBox load-time statements', () => {
  const modules = readdirSync(TYPEBOX_BUILD, { recursive: true, encoding: 'utf8' }).filter(
    (entry) => entry.endsWith('.mjs')
  );

  it('are only the ones the frontend build has reviewed', () => {
    const impure = modules
      .filter(
        (entry) =>
          loadTimeStatements(entry, readFileSync(join(TYPEBOX_BUILD, entry), 'utf8')).length > 0
      )
      .map((entry) => entry.split(sep).join('/'))
      .sort();
    expect(
      impure,
      `typebox modules that run code at load: expected ${JSON.stringify(REVIEWED_MODULES)} | received ${JSON.stringify(impure)}. Read the new ones: createTypeBoxTreeShakingPlugin drops a module when nothing it exports is used.`
    ).toEqual(REVIEWED_MODULES);
  });

  it('come from a TypeBox that still declares no sideEffects of its own', () => {
    const manifest = JSON.parse(
      readFileSync(join(TYPEBOX_BUILD, '..', 'package.json'), 'utf8')
    ) as { sideEffects?: unknown };
    expect(
      manifest.sideEffects,
      `typebox package.json sideEffects: expected none | received ${JSON.stringify(manifest.sideEffects)}. TypeBox now declares it, so remove createTypeBoxTreeShakingPlugin and this test.`
    ).toBeUndefined();
  });
});
