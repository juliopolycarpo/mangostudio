/**
 * The composer's editing surface: multi-line input, drafts that survive a chat
 * switch, prompt recall, and paste-to-attach. Chip behaviour lives in
 * `input-bar.test.tsx`.
 */

import { describe, expect, it, jest } from 'bun:test';

import type { ChatAttachment } from '@mangostudio/shared/chat';
import { en } from '@mangostudio/shared/i18n';
import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { InputBar } from '../../../src/features/chat/components/InputBar';
import {
  requestComposerFocus,
  setComposerDraft,
} from '../../../src/features/chat/lib/composer-draft-store';
import { render } from '../../support/harness/render';
import { createFetchScenario } from '../../support/mocks/create-fetch-scenario';

function renderComposer(overrides: Partial<React.ComponentProps<typeof InputBar>> = {}) {
  const props: React.ComponentProps<typeof InputBar> = { onSubmit: jest.fn(), ...overrides };
  return { ...render(<InputBar {...props} />), props };
}

describe('composer editing', () => {
  // Below `sm` the word is not drawn and only an icon is left, which names nothing. No
  // stylesheet is applied here, so the name is read from where CSS cannot take it away.
  it('names Send by itself, not by a word a phone does not draw', () => {
    renderComposer({ chatId: 'chat-1' });

    const send = screen.getByRole('button', { name: en.chat.input.send });
    expect(send).toHaveAttribute('aria-label', en.chat.input.send);
  });

  it('sends on Enter and breaks the line on Shift+Enter', async () => {
    const user = userEvent.setup();
    const { props } = renderComposer({ chatId: 'chat-1' });
    const box = screen.getByRole('textbox');

    await user.type(box, 'first line{Shift>}{Enter}{/Shift}second line');
    expect(box).toHaveValue('first line\nsecond line');
    expect(props.onSubmit).not.toHaveBeenCalled();

    await user.type(box, '{Enter}');
    expect(props.onSubmit).toHaveBeenCalledWith('first line\nsecond line', undefined);
  });

  it('keeps an unsent draft per chat when the composer is repointed', async () => {
    const user = userEvent.setup();
    const { rerender } = renderComposer({ chatId: 'chat-1' });

    await user.type(screen.getByRole('textbox'), 'half a thought');
    rerender(<InputBar onSubmit={jest.fn()} chatId="chat-2" />);
    expect(screen.getByRole('textbox')).toHaveValue('');

    rerender(<InputBar onSubmit={jest.fn()} chatId="chat-1" />);
    expect(screen.getByRole('textbox')).toHaveValue('half a thought');
  });

  it('takes text written into the draft store from outside, and focuses itself', () => {
    renderComposer({ chatId: 'chat-1' });

    // The store notification is a React state update, so it belongs inside
    // `act` exactly as a click would.
    act(() => {
      setComposerDraft('chat-1', 'Review my uncommitted changes');
      requestComposerFocus();
    });

    expect(screen.getByRole('textbox')).toHaveValue('Review my uncommitted changes');
    expect(screen.getByRole('textbox')).toHaveFocus();
  });

  it('walks the chat\u2019s sent prompts with the arrow keys and back out again', async () => {
    const user = userEvent.setup();
    renderComposer({ chatId: 'chat-1' });
    const box = screen.getByRole('textbox');

    await user.type(box, 'first{Enter}');
    await user.type(box, 'second{Enter}');
    expect(box).toHaveValue('');

    await user.type(box, '{ArrowUp}');
    expect(box).toHaveValue('second');
    await user.type(box, '{ArrowUp}');
    expect(box).toHaveValue('first');
    // Held at the oldest rather than wrapping round to the newest.
    await user.type(box, '{ArrowUp}');
    expect(box).toHaveValue('first');

    await user.type(box, '{ArrowDown}');
    expect(box).toHaveValue('second');
    await user.type(box, '{ArrowDown}');
    expect(box).toHaveValue('');
  });

  it('leaves ArrowDown alone while the user is just editing', async () => {
    const user = userEvent.setup();
    renderComposer({ chatId: 'chat-1' });
    const box = screen.getByRole('textbox');

    await user.type(box, 'first{Enter}');
    await user.type(box, 'still writing');
    // Not in history, so ↓ is an ordinary cursor key and must not paste a
    // stashed draft over what is in the box.
    await user.type(box, '{ArrowDown}');
    expect(box).toHaveValue('still writing');
  });

  it('uploads a pasted file and lists it as a pending attachment', async () => {
    const attachment: ChatAttachment = {
      id: 'att-1',
      chatId: 'chat-1',
      originalName: 'screenshot.png',
      mimeType: 'image/png',
      sizeBytes: 12,
      kind: 'image',
      url: '/uploads/screenshot.png',
      createdAt: 1,
    };
    const scenario = createFetchScenario();
    scenario.respondWithJson('POST', '/api/upload/chat', { body: { attachment } }).install();

    try {
      const user = userEvent.setup();
      renderComposer({ chatId: 'chat-1' });
      const box = screen.getByRole('textbox');
      box.focus();

      await user.paste(fileClipboard(new File(['x'], 'screenshot.png', { type: 'image/png' })));

      await waitFor(() => {
        expect(screen.getByText('screenshot.png')).toBeInTheDocument();
      });
      expect(box).toHaveValue('');
    } finally {
      scenario.restore();
    }
  });

  it('says why the hub refused a file', async () => {
    const scenario = createFetchScenario();
    scenario
      .respondWithJson('POST', '/api/upload/chat', {
        status: 400,
        body: { error: 'Unsupported attachment file type.', code: 'VALIDATION' },
      })
      .install();

    try {
      renderComposer({ chatId: 'chat-1' });
      screen.getByRole('textbox').focus();
      await userEvent.paste(fileClipboard(new File(['x'], 'notes.docx')));

      expect(
        await screen.findByText('Could not attach notes.docx. Unsupported attachment file type.')
      ).toBeInTheDocument();
    } finally {
      scenario.restore();
    }
  });

  describe('files attached in a chat the user then leaves', () => {
    const PNG = () => new File(['x'], 'screenshot.png', { type: 'image/png' });
    const uploaded: ChatAttachment = {
      id: 'att-1',
      chatId: 'chat-1',
      originalName: 'screenshot.png',
      mimeType: 'image/png',
      sizeBytes: 12,
      kind: 'image',
      url: '/uploads/screenshot.png',
      createdAt: 1,
    };

    /** Holds the upload open until the test answers it. */
    function holdUpload() {
      const scenario = createFetchScenario().install();
      let answer!: (response: Response) => void;
      scenario.fetchMock.mockImplementation(
        () =>
          new Promise<Response>((resolve) => {
            answer = resolve;
          })
      );
      return {
        scenario,
        answer: (response: Response) =>
          act(async () => {
            answer(response);
            await Promise.resolve();
          }),
      };
    }

    it('sends only the open chat\u2019s attachments and keeps the others for their chat', async () => {
      const scenario = createFetchScenario();
      scenario
        .respondWithJson('POST', '/api/upload/chat', { body: { attachment: uploaded } })
        .install();

      try {
        const user = userEvent.setup();
        const onSubmit = jest.fn();
        const { rerender } = renderComposer({ chatId: 'chat-1', onSubmit });
        screen.getByRole('textbox').focus();
        await user.paste(fileClipboard(PNG()));
        await screen.findByText('screenshot.png');

        rerender(<InputBar onSubmit={onSubmit} chatId="chat-2" />);
        expect(screen.queryByText('screenshot.png')).toBeNull();
        await user.type(screen.getByRole('textbox'), 'for chat two{Enter}');
        expect(onSubmit).toHaveBeenLastCalledWith('for chat two', undefined);

        rerender(<InputBar onSubmit={onSubmit} chatId="chat-1" />);
        expect(screen.getByText('screenshot.png')).toBeInTheDocument();
        await user.type(screen.getByRole('textbox'), 'for chat one{Enter}');
        expect(onSubmit).toHaveBeenLastCalledWith('for chat one', [
          expect.objectContaining({ id: 'att-1' }),
        ]);
        expect(screen.queryByText('screenshot.png')).toBeNull();
      } finally {
        scenario.restore();
      }
    });

    it('puts the files back when the message was not sent after all', async () => {
      const scenario = createFetchScenario();
      scenario
        .respondWithJson('POST', '/api/upload/chat', { body: { attachment: uploaded } })
        .install();

      try {
        const user = userEvent.setup();
        const onSubmit = jest.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
        renderComposer({ chatId: 'chat-1', onSubmit });
        const box = screen.getByRole('textbox');
        box.focus();
        await user.paste(fileClipboard(PNG()));
        await screen.findByText('screenshot.png');

        await user.type(box, 'what is wrong here?{Enter}');
        expect(await screen.findByText('screenshot.png')).toBeInTheDocument();

        await user.type(box, 'what is wrong here?{Enter}');
        expect(onSubmit).toHaveBeenLastCalledWith('what is wrong here?', [
          expect.objectContaining({ id: 'att-1' }),
        ]);
        expect(screen.queryByText('screenshot.png')).toBeNull();
      } finally {
        scenario.restore();
      }
    });

    it('files an upload that finishes late under the chat it started in', async () => {
      const { scenario, answer } = holdUpload();

      try {
        const user = userEvent.setup();
        const { rerender } = renderComposer({ chatId: 'chat-1' });
        screen.getByRole('textbox').focus();
        await user.paste(fileClipboard(PNG()));
        await screen.findByRole('status');

        rerender(<InputBar onSubmit={jest.fn()} chatId="chat-2" />);
        expect(screen.queryByRole('status')).toBeNull();
        await answer(Response.json({ attachment: uploaded }));
        expect(screen.queryByText('screenshot.png')).toBeNull();

        rerender(<InputBar onSubmit={jest.fn()} chatId="chat-1" />);
        expect(screen.getByText('screenshot.png')).toBeInTheDocument();
      } finally {
        scenario.restore();
      }
    });

    it('reports an upload that fails late in the chat it started in', async () => {
      const { scenario, answer } = holdUpload();

      try {
        const user = userEvent.setup();
        const { rerender } = renderComposer({ chatId: 'chat-1' });
        screen.getByRole('textbox').focus();
        await user.paste(fileClipboard(PNG()));
        await screen.findByRole('status');

        rerender(<InputBar onSubmit={jest.fn()} chatId="chat-2" />);
        await answer(Response.json({ error: 'disk full' }, { status: 500 }));
        expect(screen.queryByRole('status')).toBeNull();

        rerender(<InputBar onSubmit={jest.fn()} chatId="chat-1" />);
        expect(await screen.findByRole('status')).toHaveTextContent('screenshot.png');
      } finally {
        scenario.restore();
      }
    });
  });

  it('refuses a paste before a chat exists instead of letting the request 404', async () => {
    const user = userEvent.setup();
    renderComposer({ chatId: null });
    const box = screen.getByRole('textbox');
    box.focus();

    await user.paste(fileClipboard(new File(['x'], 'notes.md', { type: 'text/markdown' })));

    expect(await screen.findByRole('status')).toHaveTextContent(
      'Open a chat before attaching files.'
    );
  });

  it('pastes rich text as text, not as whatever image the clipboard also carried', async () => {
    const user = userEvent.setup();
    renderComposer({ chatId: 'chat-1' });
    const box = screen.getByRole('textbox');
    box.focus();

    const data = new DataTransfer();
    data.setData('text/plain', 'a copied paragraph');
    data.items.add(new File(['x'], 'selection.png', { type: 'image/png' }));
    await user.paste(data);

    expect(box).toHaveValue('a copied paragraph');
    expect(screen.queryByText('selection.png')).toBeNull();
  });
});

function fileClipboard(file: File): DataTransfer {
  const data = new DataTransfer();
  data.items.add(file);
  return data;
}
