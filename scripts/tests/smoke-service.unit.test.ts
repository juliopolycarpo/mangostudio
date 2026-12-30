import { describe, expect, test } from 'bun:test';

import { serviceSmokeRefusal } from '../release/smoke-service';

describe('service smoke', () => {
  test('runs on a hosted runner and nowhere a person has a service of their own', () => {
    const hosted = { GITHUB_ACTIONS: 'true', RUNNER_ENVIRONMENT: 'github-hosted' };
    expect(serviceSmokeRefusal(hosted)).toBeNull();
    for (const env of [{}, { ...hosted, RUNNER_ENVIRONMENT: 'self-hosted' }, { CI: 'true' }]) {
      expect(serviceSmokeRefusal(env), JSON.stringify(env)).toContain('GitHub-hosted runner');
    }
  });
});
