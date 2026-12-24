import { describe, expect, it, jest } from 'bun:test';

import { useGenerationControls } from '../../../src/hooks/use-generation-controls';
import { act, renderHook } from '../../support/harness/render';

describe('useGenerationControls', () => {
  it.each([
    [true, false],
    [false, true],
  ])('when sent is %p, the image tool is on afterwards: %p', async (sent, expected) => {
    const handleRespond = jest.fn(() => Promise.resolve(sent));
    const { result } = renderHook(() =>
      useGenerationControls({ handleRespond, stopGeneration: () => undefined })
    );
    act(() => result.current.setImageToolIntent(true));

    await act(async () => {
      await result.current.handleSubmit('a cat', ['file-1']);
    });

    expect(handleRespond).toHaveBeenCalledWith('a cat', 'image_generation_requested', ['file-1']);
    expect(result.current.imageToolIntent).toBe(expected);
  });

  it('leaves the image tool off when it was off for a message that comes back', async () => {
    const { result } = renderHook(() =>
      useGenerationControls({
        handleRespond: () => Promise.resolve(false),
        stopGeneration: () => undefined,
      })
    );

    await act(async () => {
      await result.current.handleSubmit('a cat');
    });

    expect(result.current.imageToolIntent).toBe(false);
  });
});
