/**
 * The local socket transport of spec/transports/local-socket.md: a Unix domain
 * socket on POSIX, a named pipe on Windows, NDJSON framed exactly as stdio is.
 *
 * One accepted connection is one session; a listener serves many at once.
 */

import type { Stats } from 'node:fs';
import { chmod, link, lstat, mkdtemp, realpath, rmdir, stat } from 'node:fs/promises';
import { connect as connectSocket, createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';

import { CLOSE_CODES } from '../close';
import type { Port } from '../port';
import { abortReason, connectDeadline, type ConnectDeadlineOptions } from './deadline';
import { asError, createStreamPort } from './node-stream';

/** Owner-only, the permission local-socket.md requires of a POSIX socket file. */
const SOCKET_MODE = 0o600;

const MAX_IPC_CONNECTIONS = 64;
const FIRST_HELLO_TIMEOUT_MS = 15_000;

/** How long a shutdown waits for a peer to close before destroying its socket. */
const CLOSE_GRACE_MS = 2000;

const WINDOWS = process.platform === 'win32';
/** Leave one byte for NUL in the native sockaddr_un pathname. */
const UNIX_SOCKET_PATH_MAX_BYTES = process.platform === 'linux' ? 107 : 103;

export interface IpcOptions {
  /** Largest line the decoder accepts; the 16 MiB default of §11 when absent. */
  readonly maxFrameBytes?: number;
}

/** How `connectIpc` dials, on top of how the port frames. */
export interface ConnectIpcOptions extends IpcOptions, ConnectDeadlineOptions {
  /** Injected connector, for tests and for a runtime with its own dialler. */
  readonly connect?: (path: string) => Socket;
}

/** A listener, and the address it actually bound. */
export interface IpcServer {
  readonly path: string;
  /** Sends `close` 4000 to every open session, then stops listening. */
  close(): Promise<IpcCloseOutcome>;
}

/** Public paths are preserved: portable stat/unlink cannot prove atomic ownership. */
export type IpcCloseOutcome = 'path-preserved' | 'no-filesystem-path';

/**
 * The reference address for a named local endpoint: a Windows named pipe, or a
 * socket file in the user's runtime directory (`$XDG_RUNTIME_DIR`, else the
 * system temporary directory).
 *
 * @example
 * ipcPath('mango-hub'); // '/run/user/1000/mango-hub.sock', or '\\\\.\\pipe\\mango-hub'
 */
export function ipcPath(name: string): string {
  assertIpcName(name);
  // Windows named pipes live in a flat namespace spelled with backslashes;
  // forward slashes are not equivalent (local-socket.md, Addresses).
  if (WINDOWS) return `\\\\.\\pipe\\${name}`;
  const runtimeDir = process.env.XDG_RUNTIME_DIR;
  const directory = runtimeDir !== undefined && runtimeDir.length > 0 ? runtimeDir : tmpdir();
  return join(directory, `${name}.sock`);
}

/**
 * Listens on a local socket and hands one port per accepted connection.
 *
 * On POSIX an existing socket file is preserved and binding refuses. The
 * socket is owner-only from the instant it exists. A socket file a
 * connection succeeds against — or one this call cannot judge — has unknown
 * ownership, and binding refuses with `EADDRINUSE`
 * rather than take it over.
 *
 * On Windows the same call creates a named pipe, and the address is **not**
 * restricted: Node exposes no way to set a pipe's security descriptor, so libuv
 * creates it with a NULL one and every local user may connect. An application
 * that needs more than process trust there must check the peer's credentials
 * and answer `close` 4401 before `hello`, as local-socket.md allows.
 *
 * @example
 * const server = await listenIpc(ipcPath('mango-hub'), (port) => new Session(port, { peer }));
 * await server.close();
 */
export async function listenIpc(
  path: string,
  onConnection: (port: Port) => void,
  options: IpcOptions = {}
): Promise<IpcServer> {
  if (!WINDOWS && Buffer.byteLength(path) > UNIX_SOCKET_PATH_MAX_BYTES) {
    throw Object.assign(
      new Error(
        `${path}: public Unix socket pathname has ${Buffer.byteLength(path)} bytes; expected at most ${UNIX_SOCKET_PATH_MAX_BYTES}; no endpoint published`
      ),
      { code: 'ENAMETOOLONG', path, syscall: 'listen' }
    );
  }
  const sockets = new Set<Socket>();
  const handles = new Set<ReturnType<typeof ipcSocketHandle>>();
  const server = createServer((socket) => {
    if (sockets.size >= MAX_IPC_CONNECTIONS) {
      discard(socket);
      return;
    }
    sockets.add(socket);
    const handle = ipcSocketHandle(socket, options);
    const port = handle.port;
    handles.add(handle);
    // An accept is transport activity, never authentication. The application must await ready.
    const deadline = setTimeout(() => {
      handle.terminate(CLOSE_CODES.PROTOCOL_ERROR, 'local socket hello deadline exceeded');
      socket.destroy();
    }, FIRST_HELLO_TIMEOUT_MS);
    deadline.unref();
    const offHello = handle.observeFrames((frame) => {
      if (frame.type === 'hello') {
        clearTimeout(deadline);
        offHello();
      }
    });
    // `onClosed` never fires for a close this side chose, so the socket's own
    // end is what prunes the tables: every path through the port destroys it.
    socket.on('close', () => {
      clearTimeout(deadline);
      offHello();
      sockets.delete(socket);
      handles.delete(handle);
    });
    try {
      onConnection(port);
    } catch (cause) {
      // A throw here would reach `net`'s connection emitter and take the whole
      // listener process down; refuse this one connection instead.
      port.close(CLOSE_CODES.INTERNAL, 'the connection handler refused this connection');
      socket.destroy(asError(cause));
    }
  });

  let stagingDirectory: string | undefined;
  if (WINDOWS) {
    // Node exposes no way to set a named pipe's security descriptor, so libuv
    // creates it with a NULL one: on Windows the address admits every local
    // user, and an application that needs more must check the peer's
    // credentials and answer `close` 4401 before `hello` (local-socket.md).
    await listening(server, path);
  } else {
    const cwd = isAbsolute(path) ? undefined : process.cwd();
    // Concatenate without collapsing '..', which the filesystem resolves after symlinks.
    const publicPath = cwd === undefined ? path : `${cwd}/${path}`;
    await refuseOccupiedSocket(path, publicPath, cwd);
    // libuv removes its bound name on close. An absolute private name stays
    // in the original directory even if the process changes working directory.
    stagingDirectory = await createStagingDirectory(publicPath);
    const staged = join(stagingDirectory, 's');
    try {
      await chmod(stagingDirectory, 0o700);
      await listening(server, staged);
      // The private directory protects the socket until its final mode is set.
      await chmod(staged, SOCKET_MODE);
      await link(staged, publicPath);
    } catch (cause) {
      if (server.listening) await stopListening(server, sockets);
      await rmdir(stagingDirectory).catch(() => undefined);
      if ((cause as NodeJS.ErrnoException).code === 'EEXIST') {
        throw occupiedPathError(path, 'address became occupied before publication');
      }
      throw asError(cause);
    }
  }
  server.on('error', () => {
    // Listening already succeeded; a later error is a connection this listener
    // never accepted, and it must not become an uncaught exception.
  });

  return {
    path,
    close: async (): Promise<IpcCloseOutcome> => {
      // The spec is explicit: a listener shutting down tells every session first.
      const closing = [...handles];
      handles.clear();
      let failure: Error | undefined;
      for (const handle of closing) {
        try {
          handle.terminate(CLOSE_CODES.RELEASED, 'listener closing');
        } catch (error) {
          // A local callback cannot prevent release of other connections.
          failure ??= asError(error);
        }
      }
      await stopListening(server, sockets);
      if (stagingDirectory) await rmdir(stagingDirectory).catch(() => undefined);
      if (failure) throw failure;
      return WINDOWS ? 'no-filesystem-path' : 'path-preserved';
    },
  };
}

/** Finds a short private staging path on the destination filesystem. */
async function createStagingDirectory(path: string): Promise<string> {
  const parent = await realpath(dirname(path));
  const device = (await stat(parent)).dev;
  // Linux sun_path is 108 bytes including NUL; Darwin/BSD use 104.
  const maximum = UNIX_SOCKET_PATH_MAX_BYTES;
  let candidate = parent;
  let lastError: Error | undefined;
  for (;;) {
    const prefix = join(candidate, '.mango-');
    // mkdtemp appends six random characters; also reserve "/s" for the socket.
    if (Buffer.byteLength(prefix) + 8 <= maximum && (await stat(candidate)).dev === device) {
      try {
        const directory = await mkdtemp(prefix);
        // Check the actual generated name too, rather than relying on its suffix length.
        if (Buffer.byteLength(join(directory, 's')) <= maximum) return directory;
        await rmdir(directory);
      } catch (cause) {
        const error = asError(cause);
        if (!['EACCES', 'EPERM', 'EROFS'].includes((error as NodeJS.ErrnoException).code ?? ''))
          throw error;
        lastError = error;
      }
    }
    const ancestor = dirname(candidate);
    if (ancestor === candidate) break;
    candidate = ancestor;
  }
  throw Object.assign(
    new Error(
      `${path}: cannot create private same-filesystem staging within the Unix socket pathname limit; public path preserved`,
      { cause: lastError }
    ),
    { code: (lastError as NodeJS.ErrnoException | undefined)?.code ?? 'ENAMETOOLONG', path }
  );
}

/**
 * Connects to a local socket and returns the port for that connection. The
 * promise rejects with the operating system's error when the path has no
 * listener.
 *
 * An attempt nobody completes would otherwise stay in flight for as long as
 * the process lives: a listener whose accept queue no one drains, a named pipe
 * whose server stopped answering. `timeoutMs` and `signal` bound it — the
 * socket is destroyed and the promise rejects with a `TimeoutError` or with
 * the reason the caller aborted with.
 *
 * @example
 * const session = new Session(await connectIpc(ipcPath('mango-hub'), { timeoutMs: 5000 }), {
 *   peer,
 * });
 */
export function connectIpc(path: string, options: ConnectIpcOptions = {}): Promise<Port> {
  return new Promise((resolve, reject) => {
    const deadline = connectDeadline(path, options);
    if (deadline.signal.aborted) {
      deadline.dispose();
      reject(abortReason(path, deadline.signal));
      return;
    }

    let socket: Socket;
    try {
      socket = (options.connect ?? connectSocket)(path);
    } catch (cause) {
      // A dialler that refuses the address before it opens anything settles
      // here, and the deadline it was given must not outlive the attempt.
      deadline.dispose();
      reject(asError(cause));
      return;
    }

    let settled = false;
    const finish = (settleWith: () => void): void => {
      if (settled) return;
      settled = true;
      socket.removeListener('error', onError);
      deadline.signal.removeEventListener('abort', onAbort);
      deadline.dispose();
      settleWith();
    };
    const onError = (error: Error): void => {
      finish(() => {
        discard(socket);
        reject(error);
      });
    };
    function onAbort(): void {
      finish(() => {
        discard(socket);
        reject(abortReason(path, deadline.signal));
      });
    }

    deadline.signal.addEventListener('abort', onAbort, { once: true });
    socket.once('error', onError);
    socket.once('connect', () => {
      finish(() => resolve(ipcSocketPort(socket, options)));
    });
  });
}

/**
 * Lets go of a socket the attempt abandoned. `finish` has already removed the
 * listener that settled the promise, so a socket that reports after it was
 * destroyed — a pipe the peer reset, a dialler of the caller's own — would
 * reach an `EventEmitter` with no `error` listener, and one of those is
 * rethrown as an uncaught exception rather than ignored.
 */
function discard(socket: Socket): void {
  socket.on('error', () => {
    // The rejection already said why this attempt ended.
  });
  socket.destroy();
}

/**
 * One connection, one port: the socket is both the sink and the byte source.
 *
 * Exported for this module's tests and for a server that already owns its
 * socket; the package entry deliberately publishes only `listenIpc`,
 * `connectIpc` and `ipcPath`.
 *
 * @example
 * const port = ipcSocketPort(await rawConnect(path), {});
 */
export function ipcSocketPort(socket: Socket, options: IpcOptions): Port {
  return ipcSocketHandle(socket, options).port;
}

function ipcSocketHandle(socket: Socket, options: IpcOptions): ReturnType<typeof createStreamPort> {
  return createStreamPort(socket, socket, {
    ...(options.maxFrameBytes !== undefined ? { maxFrameBytes: options.maxFrameBytes } : {}),
    onRelease: () => releaseSocket(socket),
  });
}

/**
 * Releases the descriptor once the farewell is on the wire. `end` only
 * half-closes, and nothing reads this socket any more, so waiting for the
 * peer's own FIN would pin the descriptor for the listener's whole lifetime
 * without anyone learning anything from it.
 */
function releaseSocket(socket: Socket): void {
  if (socket.destroyed) return;
  if (socket.writableFinished) {
    socket.destroy();
    return;
  }
  // A socket that never flushes (a peer that stopped reading) still has to go.
  const grace = setTimeout(() => socket.destroy(), CLOSE_GRACE_MS);
  grace.unref();
  socket.once('finish', () => {
    clearTimeout(grace);
    socket.destroy();
  });
}

/** Refuses a name that could escape its directory or name a different pipe. */
function assertIpcName(name: string): void {
  const invalid =
    name.length === 0 || name.includes('/') || name.includes('\\') || name.includes('..');
  if (!invalid) return;
  throw new Error(
    `ipc name is ${JSON.stringify(name)}; expected one non-empty path segment without "/", "\\" or ".."`
  );
}

function occupiedPathError(path: string, reason: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${path}: ${reason}; path preserved; expected a free address`), {
    code: 'EADDRINUSE',
    path,
    syscall: 'listen',
  });
}

/** Refuses occupied paths. A refused dial cannot authorize a later pathname unlink. */
async function refuseOccupiedSocket(path: string, publicPath: string, cwd?: string): Promise<void> {
  let stats: Stats;
  try {
    stats = await lstat(publicPath);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw cause;
  }
  if (!stats.isSocket()) throw occupiedPathError(path, 'address is occupied by a non-socket');

  let verdict: ProbeVerdict;
  if (Buffer.byteLength(publicPath) <= UNIX_SOCKET_PATH_MAX_BYTES) {
    verdict = await probe(publicPath);
  } else if (cwd === process.cwd()) {
    // The relative pathname may fit even though its absolute form does not.
    verdict = await probe(path);
  } else {
    verdict = { outcome: 'inconclusive', reason: 'working directory changed before probe' };
  }
  throw Object.assign(occupiedPathError(path, `probe ${verdict.outcome} (${verdict.reason})`), {
    probeOutcome: verdict.outcome,
    probeReason: verdict.reason,
  });
}

/** Observation only: no outcome is cleanup authority. Internal export for controlled fixtures. */
export interface ProbeVerdict {
  readonly outcome: 'connected' | 'refused' | 'inconclusive';
  readonly reason: string;
}

export function probeError(code: string | undefined): ProbeVerdict {
  return {
    outcome: code === 'ECONNREFUSED' || code === 'ENOENT' ? 'refused' : 'inconclusive',
    reason: code ?? 'unknown error',
  };
}

const PROBE_TIMEOUT_MS = 1000;

/** A positive dial enqueues a real connection; it sends no hello or application data. */
export function probe(
  path: string,
  connect: (path: string) => Socket = connectSocket
): Promise<ProbeVerdict> {
  return new Promise((resolve) => {
    let socket: Socket;
    try {
      socket = connect(path);
    } catch (cause) {
      resolve(probeError((cause as NodeJS.ErrnoException).code));
      return;
    }
    let settled = false;
    const finish = (verdict: ProbeVerdict): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.removeListener('connect', onConnect);
      socket.removeListener('error', onError);
      discard(socket);
      resolve(verdict);
    };
    const onConnect = (): void =>
      finish({ outcome: 'connected', reason: 'connection established' });
    const onError = (error: NodeJS.ErrnoException): void => finish(probeError(error.code));
    const timer = setTimeout(
      () => finish({ outcome: 'inconclusive', reason: 'timeout' }),
      PROBE_TIMEOUT_MS
    );
    timer.unref();
    socket.once('connect', onConnect);
    socket.once('error', onError);
  });
}

function listening(server: Server, path: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error): void => {
      server.removeListener('listening', onListening);
      reject(error);
    };
    const onListening = (): void => {
      server.removeListener('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(path);
  });
}

/**
 * Stops accepting and waits for the open connections to close. A peer that
 * never answers the `close` frame is disconnected after a bounded grace, so a
 * shutdown is delayed by a rude peer but never blocked by one.
 */
function stopListening(server: Server, sockets: Set<Socket>): Promise<void> {
  return new Promise((resolve) => {
    const grace = setTimeout(() => {
      for (const socket of sockets) socket.destroy();
    }, CLOSE_GRACE_MS);
    grace.unref();
    server.close(() => {
      clearTimeout(grace);
      resolve();
    });
  });
}
