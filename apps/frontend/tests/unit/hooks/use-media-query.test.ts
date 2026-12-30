import { afterEach, describe, expect, it } from 'bun:test';

import { act, renderHook } from '@testing-library/react';

import { useMediaQuery } from '../../../src/hooks/use-media-query';

const harnessMatchMedia = globalThis.matchMedia;

/** A window whose width a test changes: answers `(min-width: <n>px)` and tells its listeners. */
class FakeWindowWidth {
  private readonly listeners = new Set<() => void>();
  constructor(private width: number) {}

  readonly matchMedia = (query: string) => {
    const minWidth = Number(/\(min-width: (\d+)px\)/.exec(query)?.[1]);
    const isWideEnough = () => this.width >= minWidth;
    return {
      get matches() {
        return isWideEnough();
      },
      addEventListener: (_type: string, listener: () => void) => this.listeners.add(listener),
      removeEventListener: (_type: string, listener: () => void) => this.listeners.delete(listener),
    } as unknown as MediaQueryList;
  };

  resize(width: number): void {
    this.width = width;
    for (const listener of this.listeners) listener();
  }

  get listenerCount(): number {
    return this.listeners.size;
  }
}

describe('useMediaQuery', () => {
  afterEach(() => {
    globalThis.matchMedia = harnessMatchMedia;
  });

  it('follows the window, and stops listening when unmounted', () => {
    const fakeWindow = new FakeWindowWidth(375);
    globalThis.matchMedia = fakeWindow.matchMedia;
    const { result, unmount } = renderHook(() => useMediaQuery('(min-width: 768px)'));
    expect(result.current).toBe(false);

    act(() => fakeWindow.resize(1024));
    expect(result.current).toBe(true);

    unmount();
    expect(fakeWindow.listenerCount).toBe(0);
  });
});
