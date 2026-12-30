import type { ChatAttachment } from '@mangostudio/shared/chat';
import type { ToolIntent } from '@mangostudio/shared/generation';
import { useCallback, useState } from 'react';

interface UseGenerationControlsParams {
  /** Resolves to false when the message was given back to the composer. */
  readonly handleRespond: (
    prompt: string,
    toolIntent?: ToolIntent,
    attachments?: ChatAttachment[]
  ) => Promise<boolean>;
  readonly stopGeneration: () => void;
}

export function useGenerationControls({
  handleRespond,
  stopGeneration,
}: UseGenerationControlsParams) {
  const [imageToolIntent, setImageToolIntent] = useState(false);

  const handleSubmit = useCallback(
    async (prompt: string, attachments?: ChatAttachment[]) => {
      const intent = imageToolIntent ? ('image_generation_requested' as const) : undefined;
      setImageToolIntent(false);
      const sent = await handleRespond(prompt, intent, attachments);
      // The message is back in the composer, so what it asked for is too.
      if (!sent && intent) setImageToolIntent(true);
      return sent;
    },
    [handleRespond, imageToolIntent]
  );

  const handleStop = useCallback(() => {
    stopGeneration();
    setImageToolIntent(false);
  }, [stopGeneration]);

  return {
    imageToolIntent,
    setImageToolIntent,
    handleSubmit,
    handleStop,
  };
}
