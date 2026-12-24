import type { ToolIntent } from '@mangostudio/shared/generation';
import { useCallback, useState } from 'react';

interface UseGenerationControlsParams {
  /** Resolves to false when the message was given back to the composer. */
  readonly handleRespond: (
    prompt: string,
    toolIntent?: ToolIntent,
    attachmentIds?: string[]
  ) => Promise<boolean>;
  readonly stopGeneration: () => void;
}

export function useGenerationControls({
  handleRespond,
  stopGeneration,
}: UseGenerationControlsParams) {
  const [imageToolIntent, setImageToolIntent] = useState(false);

  const handleSubmit = useCallback(
    (prompt: string, attachmentIds?: string[]) => {
      const intent = imageToolIntent ? ('image_generation_requested' as const) : undefined;
      setImageToolIntent(false);
      return handleRespond(prompt, intent, attachmentIds);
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
