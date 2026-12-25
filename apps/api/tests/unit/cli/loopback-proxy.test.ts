/**
 * The CLI talks to the hub on this machine directly, whatever proxy the shell names.
 * Bun reads the proxy variables, so each check runs in a child that has them set.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { resolve } from 'node:path';

const CLI = resolve(import.meta.dir, '../../../src/cli');

/** Stands in for the network's proxy and records the requests that reach it. */
class RecordingProxy {
  readonly received: string[] = [];
  readonly server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: (request) => {
      this.received.push(`${request.method} ${new URL(request.url).pathname}`);
      return new Response('from the proxy', { status: 502 });
    },
  });
}

let hub: ReturnType<typeof Bun.serve>;
let proxy: RecordingProxy;

beforeAll(() => {
  proxy = new RecordingProxy();
  hub = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: (request) =>
      request.method === 'POST'
        ? new Response(null, { status: 202 })
        : Response.json({ status: 'ok' }),
  });
});

afterAll(async () => {
  await hub.stop(true);
  await proxy.server.stop(true);
});

async function runBehindProxy(script: string): Promise<string> {
  const proxyUrl = `http://127.0.0.1:${proxy.server.port}`;
  const { NO_PROXY: _upper, no_proxy: _lower, ...env } = process.env;
  const child = Bun.spawn([process.execPath, '-e', script], {
    env: { ...env, HTTP_PROXY: proxyUrl, http_proxy: proxyUrl },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, stderr] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return stdout.trim() || stderr;
}

describe('the CLI behind HTTP_PROXY', () => {
  it('finds the running hub healthy', async () => {
    const received = await runBehindProxy(`
      const { probeHealth } = await import(${JSON.stringify(`${CLI}/health.ts`)});
      console.log(await probeHealth('127.0.0.1', ${hub.port}));
    `);

    expect({ healthy: received, proxied: proxy.received }).toEqual({
      healthy: 'true',
      proxied: [],
    });
  });

  it('sends the control token to the hub and not to the proxy', async () => {
    const received = await runBehindProxy(`
      const { requestHubShutdown } = await import(${JSON.stringify(`${CLI}/hub-shutdown-request.ts`)});
      console.log(JSON.stringify(await requestHubShutdown({
        pid: 42, port: ${hub.port}, host: '127.0.0.1', startedAt: 0, logFile: '', version: 't',
        controlToken: 'token-from-the-state-file',
      })));
    `);

    expect({ answer: received, proxied: proxy.received }).toEqual({
      answer: '{"accepted":true}',
      proxied: [],
    });
  });
});
