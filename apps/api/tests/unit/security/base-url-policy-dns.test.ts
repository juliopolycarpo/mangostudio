import { beforeEach, describe, expect, it } from 'bun:test';

import { validateBaseUrl } from '../../../src/services/providers/core/base-url-policy';
import { moduleMockerFor } from '../../support/mocks/module-mocks';

const mockModule = moduleMockerFor(import.meta.dir);

/** Named fake for `node:dns/promises`: each lookup takes the next scripted answer. */
function createFakeDns(...answers: string[]) {
  let lookups = 0;
  return {
    lookup: (hostname: string) => {
      const address = answers[lookups];
      lookups += 1;
      if (!address) {
        throw new Error(
          `expected at most ${answers.length} lookups | received: ${lookups} (${hostname})`
        );
      }
      return Promise.resolve([{ address, family: 4 }]);
    },
  };
}

describe('validateBaseUrl with the default resolver', () => {
  let dns: ReturnType<typeof createFakeDns>;

  beforeEach(async () => {
    await mockModule('node:dns/promises', () => ({
      lookup: (hostname: string) => dns.lookup(hostname),
    }));
  });

  it('refuses a name that moved from a public to a private address', async () => {
    dns = createFakeDns('104.18.33.45', '10.1.2.3');

    await validateBaseUrl('https://rebound.example.test/v1');

    await expect(validateBaseUrl('https://rebound.example.test/v1')).rejects.toThrow(
      'URL resolves to a blocked private or loopback address.'
    );
  });

  it('accepts a name again once it stops resolving to a private address', async () => {
    dns = createFakeDns('10.1.2.3', '104.18.33.45');

    await expect(validateBaseUrl('https://portal.example.test/v1')).rejects.toThrow(
      'URL resolves to a blocked private or loopback address.'
    );

    expect(await validateBaseUrl('https://portal.example.test/v1')).toBeUndefined();
  });
});
