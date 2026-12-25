import { describe, expect, it, jest } from 'bun:test';

import type { ChatAttachment } from '@mangostudio/shared/chat';

import { useGenerationControls } from '../../../src/hooks/use-generation-controls';
import { act, renderHook } from '../../support/harness/render';

const FILE: ChatAttachment = {
  id: 'file-1',
  chatId: 'chat-1',
  originalName: 'cat.png',
  mimeType: 'image/png',
  sizeBytes: 4,
  kind: 'image',
  url: '/uploads/cat.png',
  createdAt: 1,
};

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
      await result.current.handleSubmit('a cat', [FILE]);
    });

    expect(handleRespond).toHaveBeenCalledWith('a cat', 'image_generation_requested', [FILE]);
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
