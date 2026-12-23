import { expect, it } from 'bun:test';

import { makeMangoConfig } from '../../support/mango-config-fixture';

it('replaces the overridden section and keeps the rest', () => {
  const config = makeMangoConfig({ database: { path: '/elsewhere/hub.sqlite' } });

  expect(config.database.path).toBe('/elsewhere/hub.sqlite');
  expect(config).toEqual({ ...makeMangoConfig(), database: { path: '/elsewhere/hub.sqlite' } });
});
