import { afterEach, describe, expect, it } from 'bun:test';

import { readBrowserStorage, writeBrowserStorage } from '../../../src/lib/browser-storage';
import { detectLocale, LOCALE_STORAGE_KEY } from '../../../src/lib/locale-dictionaries';
import { blockBrowserStorage } from '../../support/mocks/fake-blocked-storage';

let restore: (() => void) | undefined;

afterEach(() => {
  restore?.();
  restore = undefined;
  localStorage.clear();
  sessionStorage.clear();
});

describe('browser storage', () => {
  it.each(['localStorage', 'sessionStorage'] as const)('round-trips a value in %s', (area) => {
    writeBrowserStorage(area, 'key', 'value');

    expect(readBrowserStorage(area, 'key')).toBe('value');
    expect(window[area].getItem('key')).toBe('value');
  });

  it.each(['localStorage', 'sessionStorage'] as const)('removes a key from %s for null', (area) => {
    writeBrowserStorage(area, 'key', 'value');

    writeBrowserStorage(area, 'key', null);

    // The raw read: a stored "null" would also pass a truthiness check.
    expect(window[area].getItem('key')).toBeNull();
  });

  it.each(['localStorage', 'sessionStorage'] as const)(
    'reads nothing from a blocked %s',
    (area) => {
      restore = blockBrowserStorage();

      expect(() => writeBrowserStorage(area, 'key', 'value')).not.toThrow();
      expect(() => writeBrowserStorage(area, 'key', null)).not.toThrow();
      expect(readBrowserStorage(area, 'key')).toBeNull();
    }
  );

  it('starts in the browser language when storage is blocked', () => {
    localStorage.setItem(LOCALE_STORAGE_KEY, 'pt-BR');
    restore = blockBrowserStorage();

    expect(detectLocale()).toBe(navigator.language.startsWith('pt') ? 'pt-BR' : 'en');
  });
});
