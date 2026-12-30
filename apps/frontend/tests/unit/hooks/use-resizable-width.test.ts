import { describe, expect, it, mock } from 'bun:test';

import { act, renderHook } from '@testing-library/react';

import { useResizableWidth } from '../../../src/hooks/use-resizable-width';

function renderWidth(savedWidth: number) {
  const onSave = mock((_width: number) => {});
  const view = renderHook(({ saved }) => useResizableWidth(saved, onSave), {
    initialProps: { saved: savedWidth },
  });
  const resize = (width: number) => act(() => view.result.current.onResize(width));
  const end = () => act(() => view.result.current.onResizeEnd());
  return { ...view, onSave, resize, end };
}

describe('useResizableWidth', () => {
  it('follows every step and saves the last one once', () => {
    const { result, onSave, resize, end } = renderWidth(256);
    resize(272);
    resize(288);
    expect(result.current.width).toBe(288);
    expect(onSave).not.toHaveBeenCalled();
    end();
    end();
    expect(onSave.mock.calls).toEqual([[288]]);
  });

  it('keeps a second step taken before the first one is saved', () => {
    const { result, rerender, onSave, resize, end } = renderWidth(300);
    // Home, then an arrow key before the saved 240 has come back.
    resize(240);
    end();
    resize(256);
    rerender({ saved: 240 });
    expect(result.current.width).toBe(256);
    end();
    expect(onSave.mock.calls).toEqual([[240], [256]]);
  });

  it('takes a width saved elsewhere, and the old one back when a save fails', () => {
    const { result, rerender, resize, end } = renderWidth(256);
    rerender({ saved: 320 });
    expect(result.current.width).toBe(320);
    resize(336);
    end();
    rerender({ saved: 336 });
    rerender({ saved: 320 });
    expect(result.current.width).toBe(320);
  });
});
