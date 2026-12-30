/**
 * The transcript is virtualized, so a question card unmounts when it scrolls away or its
 * chat is left. A half-written answer has to be there when the row comes back.
 */

import { describe, expect, it, jest } from 'bun:test';

import { en } from '@mangostudio/shared/i18n';
import type { MessagePart } from '@mangostudio/shared/types';
import userEvent from '@testing-library/user-event';

import { QuestionCard } from '../../../../src/features/chat/components/QuestionCard';
import { render, screen } from '../../../support/harness/render';

const part: Extract<MessagePart, { type: 'question' }> = {
  type: 'question',
  toolCallId: 'call_0',
  questions: [{ question: 'Which one?', options: [{ label: 'First' }, { label: 'Second' }] }],
};

const card = (messageId: string, onSubmit = jest.fn()) => (
  <QuestionCard messageId={messageId} part={part} onSubmit={onSubmit} />
);
const ownAnswer = () => screen.getByPlaceholderText(en.chat.question.ownAnswerPlaceholder);
const first = () => screen.getByRole('button', { name: 'First' });

describe('QuestionCard: a half-written answer', () => {
  it('comes back with its row, and only with its own message', async () => {
    const user = userEvent.setup();
    const mounted = render(card('msg-1'));
    await user.click(first());
    await user.type(ownAnswer(), 'neither, really');
    mounted.unmount();

    // Providers reuse tool call ids such as `call_0` across turns.
    const other = render(card('msg-2'));
    expect(ownAnswer()).toHaveValue('');
    expect(first()).toHaveAttribute('aria-pressed', 'false');
    other.unmount();

    render(card('msg-1'));
    expect(ownAnswer()).toHaveValue('neither, really');
    expect(first()).toHaveAttribute('aria-pressed', 'true');
  });

  it('is gone once submitted, and the answered card still shows the choice', async () => {
    const user = userEvent.setup();
    const onSubmit = jest.fn();
    const mounted = render(card('msg-1', onSubmit));
    await user.click(first());
    await user.click(screen.getByRole('button', { name: en.chat.question.submit }));
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(first()).toHaveAttribute('aria-pressed', 'true');
    mounted.unmount();

    render(card('msg-1'));
    expect(first()).toHaveAttribute('aria-pressed', 'false');
  });
});
