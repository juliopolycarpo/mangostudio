import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { BenchHubClient, startBenchHub } from '../bench/bench-hub';
import { useScratchDirs } from './support/scratch-dirs';

const makeDir = useScratchDirs();

/** Answers health and reports what it was started with. */
const FAKE_HUB = `
const server = Bun.serve({
  hostname: process.env.API_HOST,
  port: Number(process.argv.at(-1)),
  fetch: () => Response.json({ pid: process.pid, env: process.env }),
});
process.on('SIGTERM', () => { server.stop(true); process.exit(0); });
`;

function checkoutWithFakeHub(): string {
  const hubDir = makeDir('mango-bench-hub-');
  mkdirSync(join(hubDir, 'apps/api/src'), { recursive: true });
  writeFileSync(join(hubDir, 'apps/api/src/index.ts'), FAKE_HUB);
  return hubDir;
}

describe('startBenchHub', () => {
  test('runs the hub in its own home and stops it', async () => {
    const hubDir = checkoutWithFakeHub();
    const hub = await startBenchHub({
      hubDir,
      homeParent: join(hubDir, 'homes'),
      runtimeBinary: '/opt/runtime',
    });
    try {
      const { pid, env } = (await new BenchHubClient(hub.base).call('GET', '/state')) as {
        pid: number;
        env: Record<string, string>;
      };
      expect(pid).toBe(hub.pid);
      expect(env).toMatchObject({
        HOME: hub.home,
        MANGO_HOME: hub.home,
        API_HOST: '127.0.0.1',
        DATABASE_PATH: hub.databasePath,
        MANGOSTUDIO_RUNTIME_BINARY: '/opt/runtime',
      });
    } finally {
      await hub.stop();
    }

    await expect(fetch(hub.base)).rejects.toThrow();
    hub.removeHome();
    expect(existsSync(hub.home)).toBe(false);
  });

  test.skipIf(process.platform !== 'linux')(
    'reports the pid of the hub, not of its wrapper',
    async () => {
      const hubDir = checkoutWithFakeHub();
      const hub = await startBenchHub({
        hubDir,
        homeParent: join(hubDir, 'homes'),
        // The trailing command keeps the shell from replacing itself with the hub.
        wrap: (argv) => ['sh', '-c', '"$@"; exit $?', 'sh', ...argv],
      });
      try {
        const state = await new BenchHubClient(hub.base).call('GET', '/state');
        expect(state).toMatchObject({ pid: hub.pid });
      } finally {
        await hub.stop();
      }
    }
  );

  test.skipIf(process.platform !== 'linux')(
    'kills a hub that ignores SIGTERM, not only its wrapper',
    async () => {
      const hubDir = checkoutWithFakeHub();
      writeFileSync(
        join(hubDir, 'apps/api/src/index.ts'),
        FAKE_HUB.replace('server.stop(true); process.exit(0);', '')
      );
      const hub = await startBenchHub({
        hubDir,
        homeParent: join(hubDir, 'homes'),
        stopTimeoutMs: 200,
        wrap: (argv) => ['sh', '-c', '"$@"; exit $?', 'sh', ...argv],
      });
      try {
        await hub.stop();

        await expect(fetch(hub.base, { signal: AbortSignal.timeout(2000) })).rejects.toThrow();
      } finally {
        try {
          process.kill(hub.pid, 'SIGKILL');
        } catch {
          // Stopped, as it should be.
        }
      }
    }
  );
});

describe('BenchHubClient', () => {
  const servers: Bun.Server<undefined>[] = [];
  afterEach(async () => {
    await Promise.all(servers.splice(0).map((server) => server.stop(true)));
  });

  test('rejects a refused request instead of exiting, so the caller can stop its hub', async () => {
    const server = Bun.serve({
      port: 0,
      fetch: () => new Response('slow down', { status: 429 }),
    });
    servers.push(server);
    const client = new BenchHubClient(`http://127.0.0.1:${server.port}`);

    await expect(client.call('GET', '/api/chats')).rejects.toThrow(
      'GET /api/chats: expected 2xx | received 429: slow down'
    );
  });

  test('keeps cookies and the origin when it changes address', async () => {
    const server = Bun.serve({
      port: 0,
      fetch: (request) =>
        new URL(request.url).pathname === '/sign-in'
          ? new Response(null, { headers: { 'Set-Cookie': 'session=a=b; Path=/; HttpOnly' } })
          : Response.json(Object.fromEntries(request.headers)),
    });
    servers.push(server);
    const client = new BenchHubClient(`http://127.0.0.1:${server.port}`);
    await client.call('POST', '/sign-in');

    const { status, body } = await client
      .withBase(`http://localhost:${server.port}`)
      .get('/headers', 'gzip');

    expect(status).toBe(200);
    expect(JSON.parse(new TextDecoder().decode(body))).toMatchObject({
      cookie: 'session=a=b',
      origin: client.base,
      host: `localhost:${server.port}`,
      'accept-encoding': 'gzip',
    });
  });
});
