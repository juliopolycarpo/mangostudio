import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { useTheme } from '../../../src/hooks/use-theme';
import { act, renderHook } from '../../support/harness/render';

/** An operating system whose light/dark preference a test can change. */
class FakeSystemTheme {
  private dark = false;
  private readonly listeners = new Set<() => void>();

  readonly matchMedia = (media: string) => {
    const isDark = () => this.dark;
    return {
      media,
      get matches() {
        return isDark();
      },
      addEventListener: (_type: string, listener: () => void) => this.listeners.add(listener),
      removeEventListener: (_type: string, listener: () => void) => this.listeners.delete(listener),
    } as unknown as MediaQueryList;
  };

  switchTo(preference: 'dark' | 'light'): void {
    this.dark = preference === 'dark';
    for (const listener of [...this.listeners]) listener();
  }
}

describe('useTheme with the "System" theme', () => {
  const originalMatchMedia = window.matchMedia;
  let system: FakeSystemTheme;

  beforeEach(() => {
    localStorage.clear();
    system = new FakeSystemTheme();
    window.matchMedia = system.matchMedia;
  });

  afterEach(() => {
    window.matchMedia = originalMatchMedia;
    localStorage.clear();
  });

  // The harness already renders under the `ThemeProvider` being tested.
  const renderTheme = () => renderHook(() => useTheme());

  it('applies a preference the OS changed to while a fixed theme was on', () => {
    const { result } = renderTheme();
    act(() => result.current.setConfig({ appTheme: 'light' }));
    act(() => system.switchTo('dark'));
    expect(result.current.resolvedTheme, 'theme while Light is chosen').toBe('light');

    act(() => result.current.setConfig({ appTheme: 'system' }));

    expect(result.current.resolvedTheme, 'theme after choosing System').toBe('dark');
    expect(document.documentElement.dataset.theme, 'theme on the page').toBe('dark');
  });

  it('follows the OS while it is chosen', () => {
    const { result } = renderTheme();
    act(() => result.current.setConfig({ appTheme: 'system' }));
    expect(result.current.resolvedTheme).toBe('light');

    act(() => system.switchTo('dark'));

    expect(result.current.resolvedTheme).toBe('dark');
  });
});
