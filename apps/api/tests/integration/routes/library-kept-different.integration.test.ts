/**
 * "Keep them different" as the matrix sees it: the scan answers mark the
 * resource, the DELETE route takes the decision back, and a copy with new
 * content is reported as divergent again.
 */

import { afterEach, describe, expect, it } from 'bun:test';

import type { LibraryLocationId, LibraryResource } from '@mangostudio/shared/library';
import { Elysia } from 'elysia';

import { recordDivergenceAck } from '../../../src/modules/library/application/conflict-resolution';
import { createEnvironmentLibraryService } from '../../../src/modules/library/application/environment-library-service';
import {
  createLibraryRoutes,
  createLibraryRouteService,
} from '../../../src/modules/library/http/library-routes';
import { createPropagationRoutes } from '../../../src/modules/library/http/propagation-routes';
import type { RuntimeClient } from '../../../src/services/runtime-client/runtime-client';
import { createAuthenticatedApiTestApp } from '../../support/harness/create-api-test-app';

const TEST_USER = {
  id: 'library-kept-different-user',
  name: 'Kept Different User',
  email: 'library-kept-different@mangostudio.test',
};

/** Named fake for a machine that holds one skill in two locations. */
class FakeTwoCopyRuntime {
  readonly hashes = new Map<LibraryLocationId, string>([
    ['mango-skills', 'hash-a'],
    ['claude-skills', 'hash-b'],
  ]);

  asRuntimeClient(): RuntimeClient {
    return {
      manifest: { features: { library: true } },
      library: {
        scan: () =>
          Promise.resolve({
            entries: [...this.hashes].map(([locationId, contentHash]) => ({
              ref: { kind: 'skill', slug: 'gh' },
              instance: {
                locationId,
                path: `/home/fake/${locationId}/gh`,
                modifiedAtMs: 1,
                format: 'markdown-frontmatter',
                valid: true,
                contentHash,
                sizeBytes: 10,
              },
            })),
            unreadableEntries: [],
          }),
      },
    } as unknown as RuntimeClient;
  }
}

let restoreAuth: (() => void) | null = null;

afterEach(() => {
  restoreAuth?.();
  restoreAuth = null;
});

describe('copies kept different on purpose', () => {
  it('are marked in the scan until the choice is taken back or a copy changes', async () => {
    const runtime = new FakeTwoCopyRuntime();
    const library = createEnvironmentLibraryService({
      resolveClient: () => Promise.resolve(runtime.asRuntimeClient()),
      cacheTtlMs: 0,
    });
    const { app, restore } = createAuthenticatedApiTestApp(
      TEST_USER,
      new Elysia()
        .use(createLibraryRoutes(createLibraryRouteService(library)))
        .use(createPropagationRoutes())
    );
    restoreAuth = restore;
    const keptDifferent = async () => {
      const [list, detail] = await Promise.all(
        ['/library/resources?kind=skill', '/library/resources/skill:gh'].map(async (path) => {
          const response = await app.handle(new Request(`http://localhost${path}`));
          expect(response.status).toBe(200);
          return (await response.json()) as unknown;
        })
      );
      return {
        list: (list as { resources: LibraryResource[] }).resources[0]?.keptDifferent,
        detail: (detail as LibraryResource).keptDifferent,
      };
    };
    // The wizard read a second machine too, which holds a third version.
    const accept = () =>
      recordDivergenceAck(TEST_USER.id, {
        resourceKey: 'skill:gh',
        contentHashes: ['hash-a', 'hash-b', 'hash-c'],
      });

    expect(await keptDifferent()).toEqual({ list: undefined, detail: undefined });
    await accept();
    expect(await keptDifferent()).toEqual({ list: true, detail: true });

    const forgotten = await app.handle(
      new Request('http://localhost/library/divergence/acks/skill:gh', { method: 'DELETE' })
    );
    expect(forgotten.status).toBe(204);
    expect(await keptDifferent()).toEqual({ list: undefined, detail: undefined });

    await accept();
    runtime.hashes.set('claude-skills', 'hash-edited');
    expect(await keptDifferent()).toEqual({ list: undefined, detail: undefined });
  });
});
