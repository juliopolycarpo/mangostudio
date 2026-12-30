# Live Terminal

MangoStudio can open a real interactive shell on the machine an environment describes and
show it in the browser: as a **Terminal** panel in the chat's rail, or as its own browser
window from `/terminal`. Several sessions can run at once. The shell runs where the
environment's runtime runs — Local, stdio, WSL, SSH, container, or a paired machine — never
on the hub by special case.

## Where things run

| Concern                                                      | Owner                                  |
| ------------------------------------------------------------ | -------------------------------------- |
| The PTY, the shell process, its environment and its lifetime | Runtime (`crates/mangostudio-runtime`) |
| Who may open a session, the registry, limits, idle reaping   | Hub (`apps/api`)                       |
| Relaying bytes to the browser and flow control per socket    | Hub (`apps/api`)                       |
| Session shape, socket framing, limits                        | Shared (`apps/shared`)                 |
| Rendering, keystrokes, resize, acknowledgements              | Frontend (xterm.js)                    |

The runtime opens the PTY itself (`crates/mangostudio-runtime/src/terminal/pty.rs`): on Unix the
shell is a session leader with the PTY as its controlling terminal, so it owns its job control; on
Windows it runs under ConPTY. Either way it lives in the same guardian or kill-on-close Job as any
supervised process. There is no native addon to ship. The runtime keeps
each session's last 256 KiB of output so a viewer that comes back sees where it was.

## Protocol

Eight runtime methods carry the session — `terminal.open`, `attach`, `detach`, `write`,
`resize`, `ack`, `close`, `list` — and one event topic, `terminal.output`, streams bytes up
to the hub keyed by the hub-minted session id. Every method except
`close` needs the `shell` capability, so a `readonly` machine refuses them, listing included.
`close` needs nothing, so a session can still be ended after `shell` is withdrawn. The runtime announces
`terminal: true` on its manifest and health report only when the owner granted `shell`, a
shell is present, and the build can open a PTY. Absent means unavailable.

The runtime never emits `terminal.output` before a hub has called `terminal.attach` on that
session. That invariant is what makes the topic additive: a hub too old to decode the
payload never receives it.

The browser talks to `/api/terminal/:id`, a WebSocket route of its own. `/api/ws` stays
invalidation-only. Frames are binary with a one-byte type prefix: client `data`, `resize`,
`ack`, `ping`; server `data`, `exit`, `notice`, `pong`, `error`, `replay`. The codec lives in
`@mangostudio/shared/terminal`.

A `replay` frame precedes scrollback that an earlier viewer already rendered and says how many bytes
of `data` it covers. Output can contain questions to the terminal (cursor position, colours, device
attributes, a focus report), and xterm.js answers each one as input. For the replayed bytes the
browser drops those answers, because the shell would read them as typed text; keystrokes always go
through, and output after the replay is answered as usual. Replayed clipboard writes are skipped too.
The first viewer of a session gets no such frame, since a shell can be waiting for an answer to what
it asked before anyone attached. A question asked while no viewer was attached is not answered later.

An `error` frame reports a `data` frame the runtime refused: a `code` and whether it is
`retryable`. The hub retries a transient refusal (a consent read that timed out) once, holding
later input behind it, before reporting `consent_unconfirmed`. `consent_revoked` is permanent,
so the socket closes after the frame. The runtime keeps a shell grant confirmed in the last 30
seconds for input when a later consent read is slow; a denial still revokes the session at once.

The socket closes with `4401` when the browser session that opened it is revoked or expires,
and input still queued on it is dropped. The shell keeps running for its owner, who can attach
again after signing in, until its idle timeout.

## Clipboard

A program can put text on the user's clipboard with OSC 52. A request to read the clipboard gets no
answer: the output that asks can come from any printed file or remote machine. A payload that is
empty or not valid base64 leaves the clipboard as it is.

## Flow control

The socket options every hub WebSocket route shares close a connection at 64 KiB of
backpressure rather than throttling it. So flow control is explicit and lives in three places:

- **Browser.** After xterm.js parses a chunk, the client acknowledges the bytes. Acks are
  coalesced, not sent per frame.
- **Hub.** Acks are relayed to the runtime as `terminal.ack`. The relay keeps its own queue
  per socket, sends only while the socket's buffered amount stays under 48 KiB, resumes on
  drain, and past 1 MiB queued discards the oldest bytes and sends one `queue_overflow`
  notice.
- **Runtime.** Emission is credit-gated: at most 256 KiB may be in flight unacknowledged.
  Output beyond the window waits in a 1 MiB pending buffer; past that the oldest bytes are
  discarded and one `dropped` marker goes out when the stream resumes. The terminal draws it
  as a dim line.

A `yes` loop therefore costs bounded memory on every hop, and the socket is never closed by
the server for being fast.

Input flows the other way with no such window. The hub sends `data` and `resize` to the runtime one
at a time and holds at most 256 of them per socket; past that it closes the socket. Acknowledgements
and the heartbeat do not wait in that queue, so a paste into a program that does not read its input
leaves the output running. Ctrl+C overtakes a write that has gone unanswered for a second and drops
the rest of the paste. On every Ctrl+C the runtime first discards what the program had not read, as
the kernel does once it sees the Ctrl+C, so none of the paste reaches the shell. A program in raw mode reads Ctrl+C as a byte, so
there it waits behind the paste; closing the tab always works.

## Sessions

Sessions belong to the runtime and outlive the browser socket. Closing the panel or
switching tabs detaches; attaching again replays the scrollback. One viewer holds a session
at a time: popping it out into a window takes it from the rail, which then offers to bring it
back.

A viewer attaches in three steps, and the order is the contract: `terminal.detach` to quiesce
whatever the last one left running, then the output subscription, then `terminal.attach`.
Only that order makes every frame either scrollback or newer than it — the topic has no
buffer, so subscribing after the reply loses whatever shared its read, and subscribing before
the quiescing detach replays bytes the scrollback already carries.

A session ends when the user closes it, when it sits with no viewer for
`idle_timeout_minutes`, when the runtime connection drops, or when the hub stops. The hub's
registry is in memory; sessions do not survive a hub restart.

Ending a session kills everything in the shell's own session, background jobs included. A daemon
started with `setsid`, `tmux` or `ssh-agent` keeps running. It cannot hold the session open: output
still arriving 500 ms after the shell is gone is dropped and the exit is reported.

## Who may open one

Same capability as `shell.run`: `allow.shell` on the runtime. On the **Local** runtime — a
child of the hub on the hub's own OS account — a terminal additionally requires the Local
connection to be identity-attested: the single-owner claim the external-agent path already
enforces. A second MangoStudio user on the same
hub closes every Local terminal and refuses new ones with `TERMINAL_NOT_ISOLATED`.

The shell's environment is the runtime's own with secret-shaped variables stripped exactly as
`shell.run` strips them, plus `TERM=xterm-256color`, `COLORTERM=truecolor` and
`MANGOSTUDIO_TERMINAL=1`. When none of `LC_ALL`, `LC_CTYPE` and `LANG` is set, as in most container
images, it also gets `LC_CTYPE=C.UTF-8` (`en_US.UTF-8` on macOS) if that locale is installed, so
that bash accepts accented letters. The audit log records the shell, working directory and size for
`terminal.open`; keystrokes are never written.

## Configuration

```toml
[terminal]
enabled = true
idle_timeout_minutes = 30
max_sessions_per_user = 8
scrollback_kib = 256
```

Environment: `MANGO_TERMINAL_ENABLED`, `MANGO_TERMINAL_IDLE_TIMEOUT_MINUTES`,
`MANGO_TERMINAL_MAX_SESSIONS_PER_USER`, `MANGO_TERMINAL_SCROLLBACK_KIB`. With `enabled =
false` the panel is hidden and opens answer `TERMINAL_DISABLED`.

A runtime runs at most 16 shells for all users together. A terminal whose shell exited takes no
seat on the hub or the runtime, but the runtime keeps at most 64 terminals including those, because
each holds its scrollback.

## Limits and errors

| Refusal                                     | Code                    |
| ------------------------------------------- | ----------------------- |
| Terminals switched off on the hub           | `TERMINAL_DISABLED`     |
| Per-user cap reached                        | `TERMINAL_LIMIT`        |
| Local runtime on a multi-user hub           | `TERMINAL_NOT_ISOLATED` |
| Runtime offers no PTY, or the owner refused | `UNSUPPORTED`           |

`GET /api/terminals/availability?environmentId=…` answers all of these before anyone types,
so the panel can explain rather than fail on open. Container environments need a shell in
the image; the panel says so.

## Windows

Sessions on a Windows runtime use ConPTY (`crates/mangostudio-runtime-core/src/subprocess/windows_job.rs`)
with PowerShell (`pwsh` preferred, `powershell.exe` fallback), started inside the same
kill-on-close Job as a bounded child. Resize works. The runtime's real-shell terminal tests are
Unix-only (`#[cfg(unix)]`), so the ConPTY branch has no test of its own; the POSIX path is
covered by real-PTY tests.
