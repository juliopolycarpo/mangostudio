import { join } from 'node:path';

import { createLibraryPathEnv } from '../../src/modules/library/infrastructure/location-probe';

/** Library paths rooted in a fixture home, with skills under its `.mango`. */
export function createFixtureLibraryPathEnv(home: string) {
  return createLibraryPathEnv({
    homeDir: home,
    env: { SKILLS_DIR: join(home, '.mango', 'skills') },
  });
}
