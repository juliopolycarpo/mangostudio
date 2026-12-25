import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';

import { decodeTerminalClientMessage } from '@mangostudio/shared/terminal';
import { act, waitFor } from '@testing-library/react';
import { Terminal } from '@xterm/xterm';

import { TerminalView } from '../../../../src/features/terminal/TerminalView';
import { render } from '../../../support/harness/render';
import { FakeTerminalSocket } from './fake-terminal-socket';

const encode = (text: string) => new TextEncoder().encode(text);

/** One of each question xterm.js answers, by what a program asks. */
const QUESTIONS = {
  'primary device attributes': '\x1b[c',
  'secondary device attributes': '\x1b[>c',
  'device status': '\x1b[5n',
  'cursor position': '\x1b[6n',
  'private cursor position': '\x1b[?6n',
  'ansi mode': '\x1b[4$p',
  'private mode': '\x1b[?2004$p',
  'palette colour': '\x1b]4;1;?\x07',
  'foreground colour': '\x1b]10;?\x07',
  'background colour': '\x1b]11;?\x1b\\',
  'cursor colour': '\x1b]12;?\x07',
  'status string': '\x1bP$qm\x1b\\',
  'focus reports': '\x1b[?1004h',
} as const;

/** Answers with fixed text and records what a program put on the clipboard. */
class FakeClipboard {
  readonly written: string[] = [];
  reads = 0;
  readText = () => {
    this.reads += 1;
    return Promise.resolve('clipboard-secret');
  };
  writeText = (text: string) => {
    this.written.push(text);
    return Promise.resolve();
  };
}

let term: Terminal;
let socket: FakeTerminalSocket;
let clipboard: FakeClipboard;
let restore: (() => void)[] = [];

/** The `data` frames the view sent to the shell. */
const sentInput = () =>
  socket.sent
    .map((bytes) => decodeTerminalClientMessage(bytes))
    .flatMap((frame) => (frame.type === 'data' ? [frame.data] : []));

const typed = () => sentInput().map((data) => new TextDecoder().decode(data));

function receive(...chunks: { readonly text: string; readonly replayed?: boolean }[]) {
  act(() => {
    for (const { text, replayed } of chunks) {
      const data = encode(text);
      if (replayed) socket.emitServerMessage({ type: 'replay', replay: { bytes: data.length } });
      socket.emitServerMessage({ type: 'data', data });
    }
  });
}

/** Resolves once xterm has parsed everything received so far, with async clipboard reads done. */
async function parsed() {
  await act(async () => {
    await new Promise<void>((resolve) => term.write('', resolve));
    await Bun.sleep(0);
  });
}

beforeEach(async () => {
  FakeTerminalSocket.instances = [];
  clipboard = new FakeClipboard();
  const original = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: clipboard });
  let mounted: Terminal | undefined;
  const loadAddon = Terminal.prototype.loadAddon;
  const capture = spyOn(Terminal.prototype, 'loadAddon').mockImplementation(function (
    this: Terminal,
    addon: Parameters<Terminal['loadAddon']>[0]
  ) {
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- The view keeps its terminal private.
    mounted = this;
    loadAddon.call(this, addon);
  });
  restore = [
    () => capture.mockRestore(),
    () => {
      if (original) Object.defineProperty(navigator, 'clipboard', original);
      else Reflect.deleteProperty(navigator, 'clipboard');
    },
  ];
  render(
    <TerminalView
      sessionId="session-1"
      createSocket={(url) => new FakeTerminalSocket(url) as unknown as WebSocket}
      resolveUrl={() => 'ws://terminal.test/api/terminal/session-1'}
    />
  );
  await waitFor(() => expect(FakeTerminalSocket.instances).toHaveLength(1));
  socket = FakeTerminalSocket.instances[0] as FakeTerminalSocket;
  if (!mounted) throw new Error('expected TerminalView to mount a real xterm terminal');
  term = mounted;
  act(() => socket.open());
});

afterEach(() => {
  for (const undo of restore) undo();
});

describe('TerminalView over replayed output', () => {
  it.each(Object.entries(QUESTIONS))('sends no answer to a replayed %s', async (name, question) => {
    receive({ text: `before${question}after`, replayed: true });
    await parsed();

    expect(typed(), `expected no input for a replayed ${name}`).toEqual([]);
    expect(term.buffer.active.getLine(0)?.translateToString(true)).toBe('beforeafter');
  });

  it.each(Object.entries(QUESTIONS))('answers a live %s', async (name, question) => {
    receive({ text: question });
    await parsed();

    expect(typed(), `expected one answer to a live ${name}`).toHaveLength(1);
  });

  it('answers only the question that arrives directly after the replay', async () => {
    receive({ text: 'ab\x1b[6n', replayed: true }, { text: 'cd\x1b[6n' });
    await parsed();

    expect(typed()).toEqual(['\x1b[1;5R']);
  });

  it('covers a replay that arrives in several chunks', async () => {
    const chunks = ['a\x1b[6', 'n\x1b[c', '\x1b[6n'].map(encode);
    act(() => {
      const bytes = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
      socket.emitServerMessage({ type: 'replay', replay: { bytes } });
      for (const data of chunks) socket.emitServerMessage({ type: 'data', data });
      socket.emitServerMessage({ type: 'data', data: encode('\x1b[5n') });
    });
    await parsed();

    expect(typed()).toEqual(['\x1b[0n']);
  });

  it('sends typed keys during a replay, even one that reads like an answer', async () => {
    receive({ text: '\x1b[6n'.repeat(3), replayed: true });
    // Shift+F3 is the byte sequence of a cursor position report for row 1, column 2.
    act(() => term.input('\x1b[1;2R'));
    await parsed();
    act(() => term.input('l'));

    expect(typed()).toEqual(['\x1b[1;2R', 'l']);
  });

  it('answers everything when the hub does not announce a replay', async () => {
    receive({ text: '\x1b[6n' });
    await parsed();

    expect(typed()).toEqual(['\x1b[1;1R']);
  });

  it('answers again once the hub has discarded part of a replay', async () => {
    act(() => {
      socket.emitServerMessage({ type: 'replay', replay: { bytes: 1_000 } });
      socket.emitServerMessage({ type: 'data', data: encode('\x1b[6n') });
      socket.emitServerMessage({ type: 'notice', notice: { kind: 'queue_overflow', bytes: 996 } });
      socket.emitServerMessage({ type: 'data', data: encode('\x1b[5n') });
    });
    await parsed();

    expect(typed()).toEqual(['\x1b[0n']);
  });

  it('neither reads nor changes the clipboard for replayed output', async () => {
    const copyOld = `\x1b]52;c;${btoa('old copy')}\x07`;
    receive(
      { text: `${copyOld}\x1b]52;c;?\x07`, replayed: true },
      { text: `\x1b]52;c;${btoa('new copy')}\x07` }
    );
    await parsed();

    expect({ typed: typed(), written: clipboard.written }).toEqual({
      typed: [],
      written: ['new copy'],
    });
  });
});

describe('TerminalView and the clipboard of the user', () => {
  const copy = (payload: string, selection = 'c') => `\x1b]52;${selection};${payload}\x07`;

  it.each(['c', 'p', '', 'printed text'])('never answers a request to read %p', async (kind) => {
    receive({ text: `before\x1b]52;${kind};?\x07after` });
    await parsed();

    expect({ typed: typed(), reads: clipboard.reads }).toEqual({ typed: [], reads: 0 });
    expect(term.buffer.active.getLine(0)?.translateToString(true)).toBe('beforeafter');
  });

  // tmux names no selection; 'p' and 's' are the X11 selections a browser does not have.
  it.each([
    ['c', ['ol\u00e1']],
    ['', ['ol\u00e1']],
    ['cs', ['ol\u00e1']],
    ['p', []],
    ['s', []],
  ])('copies the text a program sends for the selection %p', async (selection, written) => {
    receive({ text: copy('b2zDoQ==', selection) });
    await parsed();

    expect(clipboard.written).toEqual(written);
  });

  it.each(['', '!', 'not base64', 'b2zDoQ'])('keeps the clipboard for %p', async (payload) => {
    receive({ text: copy(payload) });
    await parsed();

    expect(clipboard.written).toEqual([]);
  });
});

/** The part of xterm.js that turns a mouse event into the report a program asked for. */
interface TerminalMouse {
  readonly _core: {
    readonly coreMouseService: {
      triggerMouseEvent(event: Record<string, number | boolean>): boolean;
    };
  };
}

describe('TerminalView and mouse reports', () => {
  // `\x1b[M`, then button, column and row, each plus 32 and in one byte. Past column 95 that
  // byte is not text any more.
  it.each([
    ['classic', '\x1b[?1000h', [0x1b, 0x5b, 0x4d, 0x20, 0x85, 0x23]],
    ['SGR', '\x1b[?1000h\x1b[?1006h', [...encode('\x1b[<0;101;3M')]],
  ])('sends a click in the %s encoding', async (_encoding, enable, report) => {
    act(() => term.resize(120, 30));
    receive({ text: enable });
    await parsed();

    act(() => {
      const mouse = (term as unknown as TerminalMouse)._core.coreMouseService;
      const at = { col: 100, row: 2, x: 0, y: 0 };
      const keys = { ctrl: false, alt: false, shift: false };
      mouse.triggerMouseEvent({ ...at, ...keys, button: 0, action: 1 });
    });

    expect(sentInput().map((data) => [...data])).toEqual([report]);
  });
});
