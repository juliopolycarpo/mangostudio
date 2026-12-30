/**
 * The composer never drops what the user wrote or attached: a file still on its
 * way holds the send, and text typed or dropped while something else loads stays.
 */

import { describe, expect, it, jest } from 'bun:test';

import {
  CHAT_ATTACHMENT_ACCEPT,
  CHAT_ATTACHMENT_MAX_SIZE_BYTES,
  type ChatAttachment,
} from '@mangostudio/shared/chat';
import { en } from '@mangostudio/shared/i18n';
import { act, createEvent, fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';

import { InputBar } from '../../../src/features/chat/components/InputBar';
import { returnToComposer } from '../../../src/features/chat/lib/composer-draft-store';
import {
  forgetRefusedSend,
  keepRefusedSend,
  withRefusedSend,
} from '../../../src/features/chat/lib/refused-sends';
import { render } from '../../support/harness/render';
import { installFetchScenario } from '../../support/mocks/create-fetch-scenario';

const scenario = installFetchScenario();

const SCREENSHOT: ChatAttachment = {
  id: 'att-1',
  chatId: 'chat-1',
  originalName: 'screenshot.png',
  mimeType: 'image/png',
  sizeBytes: 12,
  kind: 'image',
  url: '/uploads/screenshot.png',
  createdAt: 1,
};

const MCP_SERVER = {
  id: 'srv-1',
  name: 'GitHub',
  slug: 'github',
  transport: 'stdio',
  environmentId: 'local',
  command: 'github-mcp',
  args: [],
  env: {},
  secretEnvNames: [],
  url: null,
  headerNames: [],
  enabled: true,
  timeoutMs: null,
  status: 'connected',
  createdAt: 0,
  updatedAt: 0,
} as const;

function renderComposer() {
  const onSubmit = jest.fn();
  render(<InputBar chatId="chat-1" onSubmit={onSubmit} />);
  return { user: userEvent.setup(), onSubmit };
}

/** Answers every request but the ones whose URL holds `path`, which wait for `answer`. */
function holdRequestsTo(path: string) {
  const answerOthers = scenario.fetchMock.getMockImplementation();
  const held: Array<(response: Response) => void> = [];
  scenario.fetchMock.mockImplementation((input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (!url.includes(path) && answerOthers) return answerOthers(input, init);
    return new Promise<Response>((resolve) => held.push(resolve));
  });
  return {
    held,
    answer: (index: number, body: unknown, status = 200) =>
      act(async () => {
        held[index]?.(Response.json(body, { status }));
        await Promise.resolve();
      }),
  };
}

function pngClipboard(...names: string[]): DataTransfer {
  const data = new DataTransfer();
  for (const name of names) data.items.add(new File(['x'], name, { type: 'image/png' }));
  return data;
}

function serveMcpCatalog() {
  scenario
    .respondWithJson('GET', '/api/mcp/servers', { body: { servers: [MCP_SERVER] } })
    .respondWithJson('GET', '/api/mcp/servers/srv-1/prompts', {
      body: { prompts: [{ name: 'summarize', arguments: [] }] },
    })
    .respondWithJson('GET', '/api/mcp/servers/srv-1/resources', {
      body: { resources: [{ uri: 'repo://readme', name: 'README' }] },
    });
}

describe('composer: a file that is still on its way', () => {
  it('holds Enter and Send, says why, and sends the file once it has landed', async () => {
    const upload = holdRequestsTo('/api/upload/chat');
    const { user, onSubmit } = renderComposer();
    const box = screen.getByRole('textbox');
    box.focus();
    await user.paste(pngClipboard('screenshot.png'));
    await user.type(box, 'what is wrong here?{Enter}');

    expect(onSubmit).not.toHaveBeenCalled();
    expect(box).toHaveValue('what is wrong here?');
    const send = screen.getByRole('button', { name: 'Send' });
    expect(send).toBeDisabled();
    expect(send).toHaveAccessibleDescription(en.chat.input.sendWaitsForUpload);
    expect(box).toHaveAccessibleDescription(en.chat.input.sendWaitsForUpload);

    await upload.answer(0, { attachment: SCREENSHOT });
    expect(send).toBeEnabled();
    expect(box).not.toHaveAccessibleDescription();
    await user.type(box, '{Enter}');
    expect(onSubmit).toHaveBeenCalledWith('what is wrong here?', [
      expect.objectContaining({ id: 'att-1' }),
    ]);
  });

  it('lets the message go without a file whose upload failed', async () => {
    const upload = holdRequestsTo('/api/upload/chat');
    const { user, onSubmit } = renderComposer();
    const box = screen.getByRole('textbox');
    box.focus();
    await user.paste(pngClipboard('screenshot.png'));
    await user.type(box, 'never mind');
    await upload.answer(0, { error: 'disk full' }, 500);
    expect(await screen.findByRole('status')).toHaveTextContent('screenshot.png');

    await user.type(box, '{Enter}');
    expect(onSubmit).toHaveBeenCalledWith('never mind', undefined);
  });

  it('shows each file as attached when its own upload ends, and waits for the last', async () => {
    const upload = holdRequestsTo('/api/upload/chat');
    const { user } = renderComposer();
    const box = screen.getByRole('textbox');
    box.focus();
    await user.paste(pngClipboard('screenshot.png', 'large.png'));
    await user.type(box, 'compare');
    await upload.answer(0, { attachment: SCREENSHOT });

    expect(screen.getAllByRole('status').map((chip) => chip.textContent)).toEqual([
      'Uploading large.png…',
    ]);
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
  });

  it('holds the send for an MCP resource that is still being read', async () => {
    serveMcpCatalog();
    const read = holdRequestsTo('/resources/read');
    const { user, onSubmit } = renderComposer();
    await user.click(screen.getByRole('button', { name: 'MCP' }));
    await user.click(await screen.findByText('README'));
    await waitFor(() => expect(read.held).toHaveLength(1));

    const box = screen.getByRole('textbox');
    await user.type(box, 'read this{Enter}');
    expect(onSubmit).not.toHaveBeenCalled();

    await read.answer(0, { attachments: [{ ...SCREENSHOT, id: 'att-readme' }] });
    await user.type(box, '{Enter}');
    expect(onSubmit).toHaveBeenCalledWith('read this', [
      expect.objectContaining({ id: 'att-readme' }),
    ]);
  });
});

describe('composer: files the hub would refuse', () => {
  function fileOfSize(name: string, size: number): File {
    const file = new File(['x'], name, { type: 'application/pdf' });
    // Read for its size only, so 20 MB need not exist.
    Object.defineProperty(file, 'size', { value: size });
    return file;
  }

  it('uploads the files that fit and says why the others stay out', async () => {
    const upload = holdRequestsTo('/api/upload/chat');
    const { user, onSubmit } = renderComposer();
    await user.upload(screen.getByTestId('composer-file-input'), [
      fileOfSize('scan.pdf', CHAT_ATTACHMENT_MAX_SIZE_BYTES + 1),
      fileOfSize('at-limit.pdf', CHAT_ATTACHMENT_MAX_SIZE_BYTES),
      fileOfSize('blank.pdf', 0),
    ]);

    const refusal =
      'Could not attach scan.pdf: the limit is 20 MB per file. Could not attach blank.pdf: empty files are not accepted.';
    expect(screen.getByText(refusal)).toBeInTheDocument();
    expect(
      upload.held.length,
      `expected uploads: 1 (at-limit.pdf) | received: ${upload.held.length}`
    ).toBe(1);

    await upload.answer(0, { attachment: SCREENSHOT });
    expect(screen.getByText(refusal)).toBeInTheDocument();
    await user.type(screen.getByRole('textbox'), 'read it{Enter}');
    expect(onSubmit).toHaveBeenCalledWith('read it', [expect.objectContaining({ id: 'att-1' })]);
  });

  it('keeps the refusal when an upload chosen with it fails', async () => {
    const upload = holdRequestsTo('/api/upload/chat');
    const { user } = renderComposer();
    await user.upload(screen.getByTestId('composer-file-input'), [
      fileOfSize('scan.pdf', CHAT_ATTACHMENT_MAX_SIZE_BYTES + 1),
      fileOfSize('notes.pdf', 10),
    ]);
    await upload.answer(0, { error: 'disk full' }, 500);

    expect(await screen.findByText(/Could not attach notes\.pdf/)).toHaveTextContent(
      'Could not attach scan.pdf: the limit is 20 MB per file. Could not attach notes.pdf.'
    );
  });
});

describe('composer: a message that came back, though the hub had it', () => {
  it('lets go of the files that went with it, and keeps one attached since', async () => {
    const question = {
      id: 'question',
      chatId: 'chat-1',
      role: 'user' as const,
      text: 'what is wrong here?',
      timestamp: 5,
      attachments: [SCREENSHOT],
    };
    const page = (...messages: (typeof question)[]) => ({
      pages: [{ messages, nextCursor: null }],
      pageParams: [null],
    });
    // The connection is lost before the hub says that it has the message.
    const loseConnection = (prompt: string) => {
      keepRefusedSend('chat-1', page(question), [question.id], true);
      returnToComposer('chat-1', prompt);
      return Promise.resolve(false);
    };
    const upload = holdRequestsTo('/api/upload/chat');
    render(<InputBar chatId="chat-1" onSubmit={loseConnection} />);
    const user = userEvent.setup();
    const box = screen.getByRole('textbox');
    const attach = async (attachment: ChatAttachment, index: number) => {
      box.focus();
      await user.paste(pngClipboard(attachment.originalName));
      await waitFor(() => expect(upload.held).toHaveLength(index + 1));
      await upload.answer(index, { attachment });
    };
    await attach(SCREENSHOT, 0);
    await user.type(box, 'what is wrong here?{Enter}');
    expect(await screen.findByText('screenshot.png')).toBeInTheDocument();
    await attach({ ...SCREENSHOT, id: 'att-2', originalName: 'later.png' }, 1);

    act(() => {
      withRefusedSend('chat-1', page({ ...question, id: 'stored', timestamp: 9 }));
    });
    forgetRefusedSend('chat-1');

    expect(box).toHaveValue('');
    expect(screen.queryByText('screenshot.png')).not.toBeInTheDocument();
    expect(screen.getByText('later.png')).toBeInTheDocument();
  });
});

describe('composer: the next message, typed while a reply runs', () => {
  /** A composer whose send starts a reply, as the chat page wires it. */
  function ComposerWithReplies({ onSubmit }: { readonly onSubmit: jest.Mock }) {
    const [replying, setReplying] = useState(false);
    return (
      <>
        <InputBar
          chatId="chat-1"
          disabled={replying}
          isGenerating={replying}
          onStop={() => setReplying(false)}
          onSubmit={(prompt) => {
            onSubmit(prompt);
            setReplying(true);
          }}
        />
        <button type="button" onClick={() => setReplying(false)}>
          end the reply
        </button>
      </>
    );
  }

  function renderWithReplies() {
    const onSubmit = jest.fn();
    render(<ComposerWithReplies onSubmit={onSubmit} />);
    return { user: userEvent.setup(), onSubmit, box: screen.getByRole('textbox') };
  }

  it('keeps the focus and the text, and holds Enter until the reply has ended', async () => {
    const { user, onSubmit, box } = renderWithReplies();
    await user.type(box, 'first{Enter}');
    expect(screen.getByRole('button', { name: en.chat.input.stop })).toBeInTheDocument();
    expect(box, 'a box that takes text must not be announced as unavailable').toBeEnabled();
    expect(box).not.toHaveAttribute('readonly');
    expect(box).toHaveFocus();

    await user.keyboard('second{Enter}');
    expect(box).toHaveValue('second');
    expect(onSubmit.mock.calls).toEqual([['first']]);

    act(() => screen.getByText('end the reply').click());
    expect(box).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(onSubmit.mock.calls).toEqual([['first'], ['second']]);
  });

  it('keeps the cursor in the box when Send and Stop were clicked', async () => {
    const { user, box } = renderWithReplies();
    await user.type(box, 'first');
    await user.click(screen.getByRole('button', { name: 'Send' }));
    expect(box).toHaveFocus();
    await user.click(screen.getByRole('button', { name: en.chat.input.stop }));
    expect(box).toHaveFocus();
  });

  it('leaves the box alone after a tap on Send, and keeps it after Enter, on a touch screen', async () => {
    const harnessMatchMedia = globalThis.matchMedia;
    globalThis.matchMedia = ((query: string) =>
      query === '(pointer: coarse)'
        ? { matches: true }
        : harnessMatchMedia(query)) as typeof globalThis.matchMedia;
    try {
      const { user, onSubmit, box } = renderWithReplies();
      await user.type(box, 'first');
      await user.click(screen.getByRole('button', { name: 'Send' }));
      expect(onSubmit.mock.calls).toEqual([['first']]);
      expect(box, 'focus would bring the on-screen keyboard back over the reply').not.toHaveFocus();

      act(() => screen.getByText('end the reply').click());
      await user.type(box, 'second{Enter}');
      expect(onSubmit.mock.calls).toEqual([['first'], ['second']]);
      expect(box).toHaveFocus();
    } finally {
      globalThis.matchMedia = harnessMatchMedia;
    }
  });

  it('runs no built-in command before the reply has ended', async () => {
    const onNewChat = jest.fn();
    render(
      <InputBar chatId="chat-1" onSubmit={jest.fn()} onNewChat={onNewChat} disabled isGenerating />
    );
    const user = userEvent.setup();
    const box = screen.getByRole('textbox');
    await user.type(box, '/clear{Enter}');
    expect(onNewChat).not.toHaveBeenCalled();
    expect(box).toHaveValue('/clear');
  });

  it('keeps a message that comes back while an earlier prompt is on screen', async () => {
    const { user, box } = renderWithReplies();
    await user.type(box, 'first{Enter}');
    await user.keyboard('typed since{Home}{ArrowUp}');
    expect(box).toHaveValue('first');

    act(() => returnToComposer('chat-1', 'came back'));
    expect(box).toHaveValue('came back\n\nfirst');
    await user.keyboard('{ArrowDown}');
    expect(box).toHaveValue('came back\n\nfirst');
  });
});

describe('composer: the attach button', () => {
  // Paste and drop were the only ways in, which leaves a phone with almost none.
  it('uploads the chosen files like pasted ones, and can take the same file again', async () => {
    const upload = holdRequestsTo('/api/upload/chat');
    const { user, onSubmit } = renderComposer();
    const chooser = screen.getByTestId<HTMLInputElement>('composer-file-input');
    const openChooser = jest.spyOn(chooser, 'click').mockImplementation(() => undefined);

    screen.getByRole('button', { name: en.chat.input.attachFiles }).focus();
    await user.keyboard('{Enter}');
    expect(openChooser).toHaveBeenCalledTimes(1);

    const file = new File(['x'], 'screenshot.png', { type: 'image/png' });
    await user.upload(chooser, file);
    expect(chooser.value, 'a kept value would swallow a second pick of the same file').toBe('');
    expect(screen.getByRole('button', { name: 'Send' })).toHaveAccessibleDescription(
      en.chat.input.sendWaitsForUpload
    );

    await upload.answer(0, { attachment: SCREENSHOT });
    await user.type(screen.getByRole('textbox'), 'look at this{Enter}');
    expect(onSubmit).toHaveBeenCalledWith('look at this', [
      expect.objectContaining({ id: 'att-1' }),
    ]);
  });

  it('offers the types the hub stores, and still opens while a reply runs', () => {
    render(<InputBar chatId="chat-1" onSubmit={jest.fn()} disabled isGenerating />);

    expect(screen.getByRole('button', { name: en.chat.input.attachFiles })).toBeEnabled();
    expect(screen.getByTestId('composer-file-input')).toHaveAttribute(
      'accept',
      CHAT_ATTACHMENT_ACCEPT
    );
  });
});

describe('composer: text written while something else happens', () => {
  it('inserts an MCP prompt after what was typed while it was loading', async () => {
    serveMcpCatalog();
    const { user } = renderComposer();
    const box = screen.getByRole('textbox');
    await user.type(box, 'start');
    await user.click(screen.getByRole('button', { name: 'MCP' }));
    const prompt = await screen.findByText('summarize');
    const get = holdRequestsTo('/prompts/resolve');
    await user.click(prompt);
    await waitFor(() => expect(get.held).toHaveLength(1));
    await user.type(box, ' and a sentence typed meanwhile');

    await get.answer(0, { messages: [{ role: 'user', text: 'PROMPT TEXT' }] });
    await waitFor(() =>
      expect(box).toHaveValue('start and a sentence typed meanwhile\n\nPROMPT TEXT')
    );
  });

  it('leaves dragged text to the browser, which inserts it, and still takes files', () => {
    renderComposer();
    const composer = screen.getByTestId('composer');
    const text = new DataTransfer();
    text.setData('text/plain', 'a dragged paragraph');

    for (const type of ['dragOver', 'drop'] as const) {
      const event = createEvent[type](composer, { dataTransfer: text });
      fireEvent(composer, event);
      expect(
        event.defaultPrevented,
        `(${type} of text): expected default prevented: false | received: true`
      ).toBe(false);
    }
    expect(composer).toHaveAttribute('data-dragging', 'false');

    // A browser lists dragged files as the one type `Files`; happy-dom lists their MIME types.
    const files = createEvent.dragOver(composer, { dataTransfer: { types: ['Files'] } });
    fireEvent(composer, files);
    expect(files.defaultPrevented).toBe(true);
    expect(composer).toHaveAttribute('data-dragging', 'true');
  });
});
