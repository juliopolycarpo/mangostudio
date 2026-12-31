/** A throwaway hub for the benchmarks that drive its HTTP API, and a signed-in client for it. */

import { mkdirSync, mkdtempSync, openSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { fatal } from '../lib/args';
import { childEnd } from '../lib/child-end';
import {
  guardIsolatedHub,
  isolatedHubEnv,
  killHubGroup,
  reserveEphemeralPort,
} from '../lib/hub-process';

const HEALTH_TIMEOUT_MS = 120_000;
const STOP_TIMEOUT_MS = 30_000;

export interface BenchHubOptions {
  /** Checkout the hub runs from. */
  readonly hubDir: string;
  /** A compiled hub to run instead of `hubDir`'s sources. */
  readonly hubBinary?: string;
  /** Directory the throwaway home is made in: its filesystem is part of what is measured. */
  readonly homeParent: string;
  readonly runtimeBinary?: string;
  /** Interface to listen on; `0.0.0.0` lets the host's own LAN address reach the hub. */
  readonly listenHost?: string;
  /** Wraps the hub's command, for a tracer. The hub is then the wrapper's only child. */
  readonly wrap?: (hubArgv: readonly string[], home: string) => string[];
  /** How long `stop()` waits for the hub to exit after SIGTERM before killing it. */
  readonly stopTimeoutMs?: number;
}

export interface BenchHub {
  /** The hub itself, also when a wrapper runs it. */
  readonly pid: number;
  readonly port: number;
  /** Loopback origin. */
  readonly base: string;
  readonly home: string;
  readonly databasePath: string;
  stop(): Promise<void>;
  removeHome(): void;
}

/**
 * Starts a hub in its own home and waits until it answers health; exits with the log path if it
 * does not.
 * @example const hub = await startBenchHub({ hubDir: ROOT_DIR, homeParent: '.mango/bench' });
 */
export async function startBenchHub(options: BenchHubOptions): Promise<BenchHub> {
  mkdirSync(options.homeParent, { recursive: true });
  const home = mkdtempSync(join(options.homeParent, 'hub-'));
  const port = await reserveEphemeralPort();
  const hubArgv = options.hubBinary
    ? [options.hubBinary, 'serve', String(port)]
    : ['bun', join(options.hubDir, 'apps/api/src/index.ts'), 'serve', String(port)];
  const env = isolatedHubEnv(home, port);
  if (options.listenHost) env.API_HOST = options.listenHost;
  if (options.runtimeBinary) env.MANGOSTUDIO_RUNTIME_BINARY = options.runtimeBinary;
  const logPath = join(home, 'hub.log');
  const output = openSync(logPath, 'a');
  const child = Bun.spawn(options.wrap ? options.wrap(hubArgv, home) : hubArgv, {
    cwd: options.hubDir,
    env,
    stdin: 'ignore',
    stdout: output,
    stderr: output,
    // Its own group, so that a kill reaches the hub behind a wrapper too.
    detached: true,
  });
  // A detached hub no longer gets the terminal's Ctrl-C; this passes it on.
  const release = guardIsolatedHub(child, home, 'bench hub');
  const base = `http://127.0.0.1:${port}`;
  if (!(await answersHealth(base, child))) {
    // Read first: the kill below would be named as the reason.
    const received = childEnd(child) ?? 'still starting';
    await killHubGroup(child);
    fatal(
      `hub did not become healthy within ${HEALTH_TIMEOUT_MS / 1000} s | received: ${received}; see ${logPath}`
    );
  }
  // Measure and stop the hub, not the wrapper it runs under.
  const pid = options.wrap ? await onlyChildPid(child) : child.pid;
  return {
    pid,
    port,
    base,
    home,
    databasePath: env.DATABASE_PATH as string,
    async stop() {
      try {
        process.kill(pid, 'SIGTERM');
      } catch {
        // Already gone.
      }
      const exited = await Promise.race([
        child.exited.then(() => true),
        Bun.sleep(options.stopTimeoutMs ?? STOP_TIMEOUT_MS).then(() => false),
      ]);
      if (!exited) await killHubGroup(child);
      release();
    },
    removeHome: () => rmSync(home, { recursive: true, force: true }),
  };
}

async function answersHealth(base: string, child: Bun.Subprocess): Promise<boolean> {
  const deadline = performance.now() + HEALTH_TIMEOUT_MS;
  while (performance.now() < deadline && childEnd(child) === null) {
    try {
      const response = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(1000) });
      await response.text();
      if (response.status === 200) return childEnd(child) === null;
    } catch {
      // Still starting.
    }
    await Bun.sleep(50);
  }
  return false;
}

async function onlyChildPid(wrapper: Bun.Subprocess): Promise<number> {
  const out = Bun.spawnSync(['pgrep', '-P', String(wrapper.pid)])
    .stdout.toString()
    .trim();
  const pid = Number(out.split('\n')[0]);
  if (!pid) {
    await killHubGroup(wrapper);
    fatal(`wrapper (pid ${wrapper.pid}) has no hub child | received pgrep output: ${out}`);
  }
  return pid;
}

/** A cookie client. `base` picks which of the host's addresses the hub sees as the peer. */
export class BenchHubClient {
  private readonly cookies: Map<string, string>;

  /** `origin` is the hub's own origin, whatever `base` a request goes to. */
  constructor(
    readonly base: string,
    private readonly origin: string = base,
    cookies: ReadonlyMap<string, string> = new Map()
  ) {
    this.cookies = new Map(cookies);
  }

  /** The same session through another address. */
  withBase(base: string): BenchHubClient {
    return new BenchHubClient(base, this.origin, this.cookies);
  }

  headers(extra: Record<string, string> = {}): Record<string, string> {
    return {
      Origin: this.origin,
      Cookie: [...this.cookies].map(([name, value]) => `${name}=${value}`).join('; '),
      ...extra,
    };
  }

  /** One JSON request; throws naming the status unless it is 2xx. @example await client.call('POST', '/api/chats', { title }) */
  async call(method: string, path: string, body?: unknown): Promise<unknown> {
    const response = await fetch(`${this.base}${path}`, {
      method,
      headers: this.headers(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    for (const line of response.headers.getSetCookie()) {
      const pair = (line.split(';')[0] as string).trim();
      const equals = pair.indexOf('=');
      this.cookies.set(pair.slice(0, equals), pair.slice(equals + 1));
    }
    const text = await response.text();
    if (!response.ok) {
      // Not `fatal`: process.exit would skip the caller's `finally` that stops the hub.
      throw new Error(
        `${method} ${path}: expected 2xx | received ${response.status}: ${text.slice(0, 400)}`
      );
    }
    return text ? JSON.parse(text) : null;
  }

  /** GET with an exact `Accept-Encoding` and no transparent decoding of the size we report. */
  async get(
    path: string,
    acceptEncoding: string
  ): Promise<{ status: number; headers: Headers; body: Uint8Array<ArrayBuffer> }> {
    const response = await fetch(`${this.base}${path}`, {
      headers: this.headers({ 'Accept-Encoding': acceptEncoding }),
      decompress: false,
    } as RequestInit);
    return {
      status: response.status,
      headers: response.headers,
      body: new Uint8Array(await response.arrayBuffer()),
    };
  }
}
