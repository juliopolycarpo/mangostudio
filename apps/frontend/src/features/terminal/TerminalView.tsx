import type { CoreMessages } from '@mangostudio/shared/i18n';
import type {
  TerminalExit,
  TerminalNotice,
  TerminalWriteError,
} from '@mangostudio/shared/terminal';
import { FitAddon } from '@xterm/addon-fit';
import { Unicode11Addon } from '@xterm/addon-unicode11';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { Terminal } from '@xterm/xterm';
import { useEffect, useRef } from 'react';

import { Button } from '@/components/ui/Button';
import { useI18n } from '@/hooks/use-i18n';
import { useTheme } from '@/hooks/use-theme';
import { formatMessage } from '@/lib/i18n-format';

import { createAckAccounting } from './ack-accounting';
import { createReplayAnswers, type ReplayAnswers } from './replay-answers';
import { useRefreshTerminals } from './services/terminal-service';
import { allowClipboardWrites } from './terminal-clipboard';
import { clampTerminalSize } from './terminal-fit';
import { sendTextWithoutKeys } from './terminal-text-input';
import { buildTerminalTheme, fontSizePx } from './terminal-theme';
import { attachWebglRenderer } from './terminal-webgl';
import { type TerminalSocketStatus, useTerminalSocket } from './use-terminal-socket';

/** Dim-line SGR: readable as output, distinct from anything the shell prints. */
const DIM = '\x1b[2m';
const RESET = '\x1b[0m';
/** One encoder for every keystroke: `onData` fires per key, and the instance is stateless. */
const keystrokeEncoder = new TextEncoder();

function writeDimLine(term: Terminal, text: string): void {
  term.writeln(`${DIM}${text}${RESET}`);
}

export interface TerminalViewProps {
  readonly sessionId: string;
  readonly onExit?: (exit: TerminalExit) => void;
  /**
   * Puts the keyboard in this terminal. For one the user just asked for; a
   * terminal that is only shown again must leave the focus where it is.
   */
  readonly takesFocus?: boolean;
  /**
   * The caller's session list no longer holds this session. Only a `replaced`
   * view needs telling: its socket is closed, so nothing else would.
   */
  readonly unlisted?: boolean;
  /** Test seams; production callers never pass these. */
  readonly createSocket?: (url: string) => WebSocket;
  readonly resolveUrl?: (sessionId: string) => string;
}

/**
 * Mounts one `@xterm/xterm` instance over one terminal session's socket.
 *
 * One socket per mounted view: switching sessions unmounts this and mounts a
 * fresh one, which detaches from the old session (the server keeps it running
 * and replays scrollback on the next attach) rather than holding two sockets
 * open for one browser tab.
 *
 * @example
 * <TerminalView sessionId={session.id} onExit={refetchSessions} />
 */
export function TerminalView({
  sessionId,
  onExit,
  takesFocus = false,
  unlisted = false,
  createSocket,
  resolveUrl,
}: TerminalViewProps) {
  const { t } = useI18n();
  const { resolvedTheme, config } = useTheme();
  const containerRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitAddonRef = useRef<FitAddon | null>(null);
  const replayAnswersRef = useRef<ReplayAnswers | null>(null);

  // Read through refs so the mount effect — which creates one `Terminal` for
  // this component's whole lifetime — never depends on props that change
  // every render (`onExit`) or on translated strings.
  const tRef = useRef(t);
  tRef.current = t;
  const onExitRef = useRef(onExit);
  onExitRef.current = onExit;

  const socket = useTerminalSocket({
    sessionId,
    createSocket,
    resolveUrl,
    onConnected: () => {
      // The server replays scrollback on every attach; without this a
      // reconnect would show it appended after whatever was on screen.
      termRef.current?.reset();
      replayAnswersRef.current?.expectReplay(0);
      // The mount-time fits ran while this socket was still `connecting`, and
      // a frame sent then is dropped rather than queued. This is the first
      // moment the PTY can be told the size the renderer is actually using —
      // `ResizeObserver` fires on container changes, not on socket open, so
      // nothing else retries and the shell would keep wrapping at the 80x24
      // it was opened with.
      const term = termRef.current;
      const fitAddon = fitAddonRef.current;
      if (term && fitAddon) fitAndResize(term, fitAddon, socketRef.current);
    },
    onData: (bytes) => {
      replayAnswersRef.current?.write(bytes, () => ackAccountingRef.current?.add(bytes.byteLength));
    },
    onReplay: (bytes) => replayAnswersRef.current?.expectReplay(bytes),
    onExit: (exit) => {
      exitRenderedRef.current = true;
      const term = termRef.current;
      if (term) {
        writeDimLine(
          term,
          exit.reason === 'consent-revoked'
            ? tRef.current.terminal.exitedConsentRevoked
            : exit.signal
              ? formatMessage(tRef.current.terminal.exitedBySignal, { signal: exit.signal })
              : formatMessage(tRef.current.terminal.exited, { code: String(exit.exitCode ?? 0) })
        );
      }
      onExitRef.current?.(exit);
    },
    onNotice: (notice: TerminalNotice) => {
      const term = termRef.current;
      if (!term) return;
      // The hub discarded queued frames, so how much of a replay is still to come is unknown.
      if (notice.kind === 'queue_overflow') replayAnswersRef.current?.expectReplay(0);
      writeDimLine(term, noticeMessage(tRef.current, notice));
    },
    onWriteError: (error: TerminalWriteError) => {
      const term = termRef.current;
      if (!term) return;
      writeDimLine(term, writeErrorMessage(tRef.current, error));
    },
  });
  const socketRef = useRef(socket);
  socketRef.current = socket;

  // Taking over a session the hub dropped could only answer `not-found`.
  const status = socket.status === 'replaced' && unlisted ? 'not-found' : socket.status;
  const refreshTerminals = useRefreshTerminals();

  // Every status the socket cannot come back from draws a dim line, or the
  // pane is a blank black rectangle with nothing to explain it — a pop-out on
  // a session the hub no longer holds closes with 4404 and used to render
  // exactly that. `replaced` is the exception: it has an overlay with the
  // action that recovers it. GONE (4410) follows a process exit, whose `exit`
  // frame already drew its own line, so only the second case narrates.
  //
  // `gone` and `not-found` also mean the session lists are out of date. Both are
  // final for this socket, so each view asks for one read and no more.
  useEffect(() => {
    if (status === 'gone' && exitRenderedRef.current) return;
    if (status === 'gone' || status === 'not-found') void refreshTerminals();
    const message = closedStatusMessage(tRef.current, status);
    if (!message) return;
    const term = termRef.current;
    if (term) writeDimLine(term, message);
  }, [status, refreshTerminals]);

  const ackAccountingRef = useRef<ReturnType<typeof createAckAccounting> | null>(null);
  const exitRenderedRef = useRef(false);

  // Mounts one `Terminal` for this component's lifetime, reading `config` and
  // `resolvedTheme` once: `sessionId` changing remounts this component from
  // the caller's side (`key={sessionId}` on `TerminalView`), and the effects
  // below keep theme and font size live without forcing a remount.
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    // Latched by the cleanup below and read by everything this effect starts
    // that finishes later. The rail disposes this terminal on every tab
    // switch, and a continuation that resumes afterwards is working on a
    // disposed instance that still looks usable from the outside.
    let disposed = false;

    const term = new Terminal({
      // Matches `--font-mono` in index.css; xterm needs a literal font stack,
      // not a CSS custom property, to measure glyph cells correctly.
      fontFamily: '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace',
      fontSize: fontSizePx(config.fontSize),
      theme: buildTerminalTheme(resolvedTheme),
      cursorBlink: true,
      scrollback: 10_000,
      allowProposedApi: true,
      // Mirrors the visible rows into an accessibility tree. With the WebGL
      // renderer the screen is one canvas and holds no text a screen reader,
      // or a browser test, can read; this is what makes the output reachable
      // by anything that is not a pair of eyes.
      screenReaderMode: true,
    });
    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    term.loadAddon(new WebLinksAddon());
    term.loadAddon(new Unicode11Addon());
    term.unicode.activeVersion = '11';
    allowClipboardWrites(term);
    // After the addons: xterm asks the latest handler of a sequence first.
    const replayAnswers = createReplayAnswers(term);

    term.open(container);
    sendTextWithoutKeys(term);

    // WebGL is an optional accelerator: `happy-dom` and any browser without a
    // real GPU context have no `webgl2`, and a constructor throw there must
    // not take the whole terminal down with it — the DOM renderer is the
    // correct, working fallback, not a degraded one.
    const webglRenderer = attachWebglRenderer(term);

    termRef.current = term;
    fitAddonRef.current = fitAddon;
    replayAnswersRef.current = replayAnswers;

    term.onData((data) => {
      if (replayAnswers.isAnswering()) return;
      socketRef.current.send(keystrokeEncoder.encode(data));
    });
    // Mouse reports in the classic encoding: one byte per character, which UTF-8 would change.
    term.onBinary((data) => {
      socketRef.current.send(Uint8Array.from(data, (char) => char.charCodeAt(0)));
    });

    fitAndResize(term, fitAddon, socketRef.current);
    // JetBrains Mono is self-hosted; a mount before it finishes loading
    // measures cells against the fallback font and undersizes the grid. The
    // latch is belt-and-braces here — `proposeDimensions()` returns nothing
    // once `dispose()` has detached the element — but it keeps that from being
    // an addon internal this file depends on.
    void document.fonts?.ready?.then(() => {
      if (disposed) return;
      fitAndResize(term, fitAddon, socketRef.current);
    });

    const resizeObserver = new ResizeObserver(() =>
      fitAndResize(term, fitAddon, socketRef.current)
    );
    resizeObserver.observe(container);

    return () => {
      disposed = true;
      resizeObserver.disconnect();
      webglRenderer.dispose();
      term.dispose();
      termRef.current = null;
      fitAddonRef.current = null;
      replayAnswersRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- Theme and font size update in the effects below without remounting.
  }, []);

  // Its own effect, after the mount: the refreshed session list can mount a new
  // terminal before the caller hears that its request was the one that opened it.
  useEffect(() => {
    if (takesFocus) termRef.current?.focus();
  }, [takesFocus]);

  useEffect(() => {
    ackAccountingRef.current = createAckAccounting({
      onFlush: (bytes) => socketRef.current.acknowledge(bytes),
    });
    return () => ackAccountingRef.current?.dispose();
  }, []);

  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    term.options.theme = buildTerminalTheme(resolvedTheme);
  }, [resolvedTheme]);

  useEffect(() => {
    const term = termRef.current;
    const fitAddon = fitAddonRef.current;
    if (!term || !fitAddon) return;
    term.options.fontSize = fontSizePx(config.fontSize);
    fitAndResize(term, fitAddon, socketRef.current);
  }, [config.fontSize]);

  // The wrapper paints `canvas` (xterm's own theme background) and carries the
  // inset, so the output never sits flush against a border and the strip FitAddon
  // leaves under the last row is the same colour as the rows. `containerRef`
  // stays bare: FitAddon measures the box it is given, and padding on it would
  // be counted into the grid.
  return (
    <div className="relative h-full min-h-0 w-full bg-canvas p-2">
      <div ref={containerRef} className="h-full min-h-0 w-full" data-testid="terminal-view" />
      {status === 'replaced' && (
        // `z-10`: xterm stacks its own layers (the link-layer canvas is z-index
        // 2) above a sibling overlay with no z-index, which leaves the button
        // visible but unclickable.
        <div
          className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-3 bg-canvas p-6 text-center"
          data-testid="terminal-replaced-overlay"
        >
          <p className="text-sm text-fg-muted">{t.terminal.openInWindow}</p>
          <Button onClick={() => socket.reconnect()}>{t.terminal.takeOver}</Button>
        </div>
      )}
      {socket.status === 'reconnecting' && (
        <div className="absolute inset-x-0 top-0 z-10 flex justify-center p-2">
          <span className="rounded-md border border-stroke bg-surface-raised px-3 py-1 text-xs text-fg-muted shadow-popover">
            {t.terminal.reconnecting}
          </span>
        </div>
      )}
    </div>
  );
}

/**
 * What to draw when the socket reaches a status it cannot leave on its own.
 * Null for the statuses that are still live (`connecting`, `open`,
 * `reconnecting`), the one the overlay already explains (`replaced`), and the
 * one that navigates away instead (`unauthorized`).
 *
 * @example
 * const message = closedStatusMessage(t, 'not-found'); // the session is gone
 */
function closedStatusMessage(t: CoreMessages, status: TerminalSocketStatus): string | null {
  switch (status) {
    case 'gone':
      return t.terminal.disconnected;
    case 'not-found':
      return t.terminal.notFound;
    case 'forbidden':
      return t.terminal.refused;
    default:
      return null;
  }
}

function writeErrorMessage(t: CoreMessages, error: TerminalWriteError): string {
  switch (error.code) {
    case 'consent_unconfirmed':
      return t.terminal.inputNotConfirmed;
    case 'consent_revoked':
      return t.terminal.exitedConsentRevoked;
    case 'write_failed':
      return t.terminal.inputRefused;
  }
}

function noticeMessage(t: CoreMessages, notice: TerminalNotice): string {
  switch (notice.kind) {
    // Which hop discarded the bytes is the relay's business, not the viewer's:
    // both read as a gap in the output, and both name how big it was.
    case 'dropped':
    case 'queue_overflow':
      return formatMessage(t.terminal.dropped, { bytes: String(notice.bytes ?? 0) });
    case 'runtime_disconnected':
      return t.terminal.runtimeDisconnected;
  }
}

/**
 * Fits the terminal to its container, then sends the result over the wire —
 * but only when it clears the wire's minimum size, and clamped to the wire's
 * maximum. A collapsed panel or a hidden tab proposes dimensions below
 * `TERMINAL_COLS_MIN`/`ROWS_MIN`, which the server schema rejects outright;
 * an ultrawide pop-out or a small font routinely proposes past
 * `TERMINAL_COLS_MAX`, which the schema also rejects, closing the socket.
 * `term.resize` (not `fitAddon.fit()`, which would resize to the unclamped
 * proposal) keeps the PTY size the renderer actually shows.
 */
function fitAndResize(
  term: Terminal,
  fitAddon: FitAddon,
  socket: ReturnType<typeof useTerminalSocket>
): void {
  const proposed = fitAddon.proposeDimensions();
  if (!proposed) return;
  const size = clampTerminalSize(proposed);
  if (!size) return;
  term.resize(size.cols, size.rows);
  socket.resize(term.cols, term.rows);
}
