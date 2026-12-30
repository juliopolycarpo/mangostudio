import { describe, expect, it } from 'bun:test';

import type { MessagePart } from '@mangostudio/shared/types';
import { screen } from '@testing-library/react';

import { ToolCallPart } from '@/features/chat/components/parts/ToolCallPart';

import { render } from '../../support/harness/render';

const FAILED_PARTS: MessagePart[] = [
  { type: 'tool_call', toolCallId: 'call-1', name: 'bash', args: { command: 'false' } },
  { type: 'tool_result', toolCallId: 'call-1', content: '{"error":"boom"}', isError: true },
];

function renderFailedCall(isStreaming: boolean) {
  const part = FAILED_PARTS[0];
  if (part.type !== 'tool_call') throw new Error('fixture: expected a tool_call part first');
  return render(
    <ToolCallPart part={part} parts={FAILED_PARTS} index={0} isStreaming={isStreaming} />
  );
}

describe('ToolCallPart failure expansion', () => {
  it('opens a failed call while its turn is streaming', () => {
    renderFailedCall(true);
    expect(screen.getByRole('button', { name: /Bash/ })).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('boom')).toBeInTheDocument();
  });

  it('leaves a failed call in a settled turn collapsed', () => {
    renderFailedCall(false);
    expect(screen.getByRole('button')).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('boom')).not.toBeInTheDocument();
  });
});

const REFUSED_IMAGE_PARTS: MessagePart[] = [
  { type: 'tool_call', toolCallId: 'call-2', name: 'generate_image', args: { prompt: 'a cat' } },
  {
    type: 'generated_image',
    imageId: 'image-1',
    toolCallId: 'call-2',
    status: 'error',
    prompt: 'a cat',
    error: 'Refused by the provider.',
  },
  {
    type: 'tool_result',
    toolCallId: 'call-2',
    content: '{"images":[],"errors":[{"imageId":"image-1","error":"Refused by the provider."}]}',
    isError: true,
  },
];

describe('ToolCallPart beside a failed image card', () => {
  it('leaves the call closed, so the reason shows on the card alone', () => {
    const part = REFUSED_IMAGE_PARTS[0];
    if (part.type !== 'tool_call') throw new Error('fixture: expected a tool_call part first');

    render(<ToolCallPart part={part} parts={REFUSED_IMAGE_PARTS} index={0} isStreaming />);

    expect(screen.getByRole('button')).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText(/Refused by the provider/)).not.toBeInTheDocument();
  });
});
