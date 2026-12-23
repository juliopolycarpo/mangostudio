import { expect, test } from 'bun:test';
import { join } from 'node:path';

import { ROOT_DIR } from '../lib/config';
import { workflowRunJobsPath } from '../lib/workflow-run-jobs';

test('asks for every attempt in pages GitHub can answer within its 10 s limit', () => {
  const url = new URL(workflowRunJobsPath('owner/repo', 42), 'https://api.github.com');
  expect(url.pathname).toBe('/repos/owner/repo/actions/runs/42/jobs');
  expect(url.searchParams.get('filter')).toBe('all');
  // Measured on a run with 358 jobs: 50 a page took 5 s each, 100 a page always failed.
  expect(Number(url.searchParams.get('per_page'))).toBeLessThanOrEqual(50);
});

test('no script writes that path by hand', async () => {
  const offenders: string[] = [];
  for await (const file of new Bun.Glob('scripts/{ci,lib,release}/**/*.ts').scan(ROOT_DIR)) {
    if (file.replaceAll('\\', '/') === 'scripts/lib/workflow-run-jobs.ts') continue;
    if ((await Bun.file(join(ROOT_DIR, file)).text()).includes('jobs?filter=all')) {
      offenders.push(file);
    }
  }
  expect(offenders, 'expected these to use workflowRunJobsPath').toEqual([]);
});
