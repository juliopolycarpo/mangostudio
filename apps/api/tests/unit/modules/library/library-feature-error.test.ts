import { describe, expect, it } from 'bun:test';

import {
  assertLibrarySupported,
  LibraryFeatureUnavailableError,
} from '../../../../src/modules/library/domain/library-feature-error';

const clientWith = (library: boolean) => ({ manifest: { features: { library } } });

describe('assertLibrarySupported', () => {
  it('accepts a machine that advertises the library', () => {
    expect(() => assertLibrarySupported(clientWith(true), 'devbox')).not.toThrow();
  });

  it('refuses one that does not, naming the environment', () => {
    expect(() => assertLibrarySupported(clientWith(false), 'devbox')).toThrow(
      new LibraryFeatureUnavailableError(
        'Environment "devbox" does not advertise library discovery.'
      )
    );
  });
});
