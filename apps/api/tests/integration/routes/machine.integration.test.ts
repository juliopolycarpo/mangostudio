import { afterEach, describe, expect, it } from 'bun:test';

import { API_KEY_HEADER } from '@mangostudio/shared/api-keys';
import {
  type MachineConfigWriteBody,
  type MachineConfigWriteResponse,
  MachineConfigWriteResponseSchema,
  type MachineDoctorReport,
  MachineDoctorReportSchema,
  type MachineLogTail,
  MachineLogTailSchema,
  type MachineStatus,
  MachineStatusSchema,
} from '@mangostudio/shared/machine';
import {
  type MachineUpdateStatus,
  MachineUpdateStatusSchema,
  type MachineUpgradeBody,
  type UpgradeStreamEvent,
} from '@mangostudio/shared/updates';
import Value from 'typebox/value';

import type { ClientIpPolicy } from '../../../src/lib/client-ip';
import {
  MachineActionBlockedError,
  MachineActionUnavailableError,
  type MachineService,
  UpgradeUnavailableError,
} from '../../../src/modules/machine/application/machine-service';
import {
  createMachineRoutes,
  parseDoctorSections,
} from '../../../src/modules/machine/http/machine-routes';
import { apiKeyGuard } from '../../../src/plugins/api-key-guard';
import { createUsableApiKey } from '../../support/api-key-fixture';
import { insertTestUser } from '../../support/factories';
import {
  createApiTestApp,
  createAuthenticatedApiTestApp,
} from '../../support/harness/create-api-test-app';

const TEST_USER = {
  id: 'machine-user',
  name: 'Machine User',
  email: 'machine@mangostudio.test',
};

const STATUS: MachineStatus = {
  hub: { running: true, pid: 42, port: 3001, host: '127.0.0.1', launch: 'detached' },
  service: {
    schemaVersion: 1,
    platform: 'linux',
    unitName: 'mangostudio.service',
    installed: false,
    enabled: false,
    running: false,
  },
  runtimeBinary: { path: null, present: false, version: null, versionMatches: null, error: null },
  hostSlot: {
    present: false,
    profile: 'full',
    directory: '/home/j/.mango/runtime/host',
    error: null,
  },
  platform: 'linux',
  standalone: false,
  container: false,
  homeDir: '/home/j/.mango',
  logsDir: '/home/j/.mango/logs',
  configFile: null,
  actions: {
    guard: { allowed: true, reasons: [] },
    restart: { available: true, command: 'mangostudio restart' },
    installService: { available: true, command: 'mangostudio service install' },
    uninstallService: {
      available: false,
      command: 'mangostudio service uninstall',
      reason: 'not-installed',
    },
  },
};

const UPDATE_STATUS: MachineUpdateStatus = {
  installedVia: {
    manager: 'self-managed',
    channel: 'stable',
    executable: '/home/j/.mango/dist/current/mangostudio',
  },
  channel: 'stable',
  check: {
    channel: 'stable',
    currentVersion: '0.1.1',
    latestVersion: '0.2.0',
    updateAvailable: true,
    checkedAt: 0,
  },
  checksEnabled: true,
  canUpgrade: true,
  command: 'mangostudio upgrade',
};

/** Records what the routes asked for and answers from fixtures. */
class FakeMachineService implements MachineService {
  readonly clientIps: Array<string | undefined> = [];
  readonly doctorSections: string[][] = [];
  readonly doctorUsers: Array<string | undefined> = [];
  readonly tails: number[] = [];
  readonly actions: string[] = [];
  refuseWith: Error | null = null;

  status(context: { clientIp: string | undefined }): Promise<MachineStatus> {
    this.clientIps.push(context.clientIp);
    return Promise.resolve(STATUS);
  }

  update(context: { clientIp: string | undefined }): Promise<MachineUpdateStatus> {
    this.clientIps.push(context.clientIp);
    return Promise.resolve(UPDATE_STATUS);
  }

  doctor(sections: readonly string[], userId?: string): Promise<MachineDoctorReport> {
    this.doctorSections.push([...sections]);
    this.doctorUsers.push(userId);
    return Promise.resolve({
      checks: [{ label: 'Config', status: 'ok', detail: 'fine' }],
      warnings: 0,
      failures: 0,
    });
  }

  logs(tail: number): Promise<MachineLogTail> {
    this.tails.push(tail);
    if (this.refuseWith) return Promise.reject(this.refuseWith);
    return Promise.resolve({ file: '/x.log', lines: ['a'], truncated: false });
  }

  restart() {
    this.actions.push('restart');
    if (this.refuseWith) return Promise.reject(this.refuseWith);
    return Promise.resolve({ accepted: true, outcome: 'restarting-detached' as const });
  }

  service(action: 'install' | 'uninstall') {
    this.actions.push(action);
    if (this.refuseWith) return Promise.reject(this.refuseWith);
    return Promise.resolve(
      action === 'install'
        ? { accepted: true, outcome: 'service-installed' as const, unit: 'mangostudio.service' }
        : { accepted: true, outcome: 'service-removed' as const }
    );
  }

  readonly configWrites: MachineConfigWriteBody[] = [];

  writeConfig(body: MachineConfigWriteBody): Promise<MachineConfigWriteResponse> {
    this.configWrites.push(body);
    if (this.refuseWith) return Promise.reject(this.refuseWith);
    return Promise.resolve({
      applied: true,
      configFile: '/home/j/.mango/config.toml',
      installsEnabled: true,
    });
  }

  readonly upgradeCalls: { body: MachineUpgradeBody; clientIp: string | undefined }[] = [];
  upgradeEvents: UpgradeStreamEvent[] = [
    { type: 'stage', stage: 'resolve', done: false },
    {
      type: 'done',
      done: true,
      outcome: 'upgraded',
      installedVia: { manager: 'self-managed', channel: 'stable', executable: '/x' },
      currentVersion: '0.1.1',
      restart: 'not-running',
      exitCode: 0,
    },
  ];

  upgrade(
    body: MachineUpgradeBody,
    context: { clientIp: string | undefined }
  ): Promise<AsyncIterable<UpgradeStreamEvent>> {
    this.upgradeCalls.push({ body, clientIp: context.clientIp });
    if (this.refuseWith) return Promise.reject(this.refuseWith);
    const events = this.upgradeEvents;
    return Promise.resolve({
      async *[Symbol.asyncIterator]() {
        await Promise.resolve();
        for (const event of events) yield event;
      },
    });
  }
}

let restoreAuth: (() => void) | null = null;

afterEach(() => {
  restoreAuth?.();
  restoreAuth = null;
});

function mount(service: FakeMachineService, policy: Partial<ClientIpPolicy> = {}) {
  const { app, restore } = createAuthenticatedApiTestApp(
    TEST_USER,
    createMachineRoutes(service, () => ({
      trustProxy: false,
      allowDirectLoopback: true,
      ...policy,
    }))
  );
  restoreAuth = restore;
  return app;
}

describe('machine routes', () => {
  it('serves the status document to a signed-in user', async () => {
    const service = new FakeMachineService();
    const response = await mount(service).handle(new Request('http://localhost/machine/status'));
    expect(response.status).toBe(200);
    expect(Value.Check(MachineStatusSchema, await response.json())).toBe(true);
    // `app.handle` has no socket, so the peer is unknown — which is exactly
    // what the guard must treat as not local.
    expect(service.clientIps).toEqual(['unknown']);
  });

  it('serves the update status document to a signed-in user', async () => {
    const service = new FakeMachineService();
    const response = await mount(service).handle(new Request('http://localhost/machine/update'));
    expect(response.status).toBe(200);
    expect(Value.Check(MachineUpdateStatusSchema, await response.json())).toBe(true);
  });

  it('passes the guarded client IP into service.update, the same as every other machine route', async () => {
    const service = new FakeMachineService();
    await mount(service, { trustProxy: true }).handle(
      new Request('http://localhost/machine/update', {
        headers: { 'x-forwarded-for': '203.0.113.5' },
      })
    );

    expect(service.clientIps).toEqual(['203.0.113.5']);
  });

  it('refuses /machine/update without a session', async () => {
    const app = createApiTestApp(createMachineRoutes(new FakeMachineService()));
    const response = await app.handle(new Request('http://localhost/machine/update'));
    expect(response.status).toBe(401);
  });

  it('ignores a forged forwarded client when no proxy is trusted', async () => {
    const service = new FakeMachineService();
    await mount(service).handle(
      new Request('http://localhost/machine/status', {
        headers: { 'x-forwarded-for': '127.0.0.1' },
      })
    );

    expect(service.clientIps).toEqual(['unknown']);
  });

  it('resolves the client through a trusted proxy so a remote session is not local', async () => {
    const service = new FakeMachineService();
    await mount(service, { trustProxy: true }).handle(
      new Request('http://localhost/machine/status', {
        headers: { 'x-forwarded-for': '203.0.113.5' },
      })
    );

    // Behind nginx or Caddy the socket peer is the loopback proxy for every
    // caller. Taking it alone would let a remote browser read this machine's
    // raw log and restart the hub.
    expect(service.clientIps).toEqual(['203.0.113.5']);
  });

  it('reads the hop the proxy appended, not the one the caller claimed', async () => {
    const service = new FakeMachineService();
    await mount(service, { trustProxy: true }).handle(
      new Request('http://localhost/machine/status', {
        // What nginx forwards when a remote caller sends "X-Forwarded-For:
        // 127.0.0.1" and the config uses $proxy_add_x_forwarded_for, which
        // appends rather than overwrites. Caddy's reverse_proxy appends too.
        headers: { 'x-forwarded-for': '127.0.0.1, 203.0.113.5' },
      })
    );

    // Taking the first hop would hand this machine's restart button to anyone
    // who can set a header on a same-origin request.
    expect(service.clientIps).toEqual(['203.0.113.5']);
  });

  // A proxy that forwards without X-Forwarded-For leaves the peer as the only
  // candidate, and behind a proxy that peer is the proxy itself. The default
  // keeps reading it, so nothing about an unforwarded request changes.
  it('still judges an unforwarded request by its peer under the default', async () => {
    const service = new FakeMachineService();
    await mount(service, { trustProxy: true }).handle(
      new Request('http://localhost/machine/status')
    );

    // `app.handle` has no socket, so there is no peer to fall back to here;
    // what matters is that the policy did not refuse before looking.
    expect(service.clientIps).toEqual(['unknown']);
  });

  // `allowDirectLoopback = false` is the operator saying their proxy sets no
  // header, so an unforwarded request is unplaceable rather than local — and it
  // is refused under its own name, not as a caller found somewhere else.
  it('marks an unforwarded caller unverified when the fallback is off', async () => {
    const service = new FakeMachineService();
    await mount(service, { trustProxy: true, allowDirectLoopback: false }).handle(
      new Request('http://localhost/machine/status')
    );

    expect(service.clientIps).toEqual(['unverified']);
  });

  it('refuses without a session', async () => {
    const app = createApiTestApp(createMachineRoutes(new FakeMachineService()));
    const response = await app.handle(new Request('http://localhost/machine/status'));
    expect(response.status).toBe(401);
  });

  it('parses doctor sections and rejects unknown ones', async () => {
    const service = new FakeMachineService();
    const app = mount(service);
    const ok = await app.handle(new Request('http://localhost/machine/doctor?sections=library'));
    expect(ok.status).toBe(200);
    expect(Value.Check(MachineDoctorReportSchema, await ok.json())).toBe(true);
    expect(service.doctorSections).toEqual([['library']]);
    // The rows name MCP servers and connectors, which belong to an account:
    // without this the page would show every account's on a shared hub.
    expect(service.doctorUsers).toEqual([TEST_USER.id]);

    const bad = await app.handle(new Request('http://localhost/machine/doctor?sections=chatgpt'));
    expect(bad.status).toBe(422);
    expect(await bad.json()).toMatchObject({ code: 'VALIDATION' });
  });

  it('tails logs with a bounded count', async () => {
    const service = new FakeMachineService();
    const app = mount(service);
    const response = await app.handle(new Request('http://localhost/machine/logs?tail=50'));
    expect(response.status).toBe(200);
    expect(Value.Check(MachineLogTailSchema, await response.json())).toBe(true);
    expect(service.tails).toEqual([50]);

    const tooMany = await app.handle(new Request('http://localhost/machine/logs?tail=999999'));
    expect(tooMany.status).toBe(422);

    service.refuseWith = new MachineActionBlockedError({
      allowed: false,
      reasons: ['client-not-loopback'],
    });
    const refused = await app.handle(new Request('http://localhost/machine/logs?tail=50'));
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ code: 'PERMISSION_DENIED' });
  });

  it.each(['read-only', 'full'] as const)('refuses the log to a %s API key', async (scope) => {
    const service = new FakeMachineService();
    const user = await insertTestUser();
    const { key } = await createUsableApiKey(user.id, scope);
    const app = createApiTestApp(apiKeyGuard, createMachineRoutes(service));
    const get = (path: string) =>
      app.handle(new Request(`http://localhost${path}`, { headers: { [API_KEY_HEADER]: key } }));

    const logs = await get('/machine/logs?tail=50');
    expect(logs.status).toBe(403);
    expect(await logs.json()).toMatchObject({ code: 'API_KEY_SCOPE_FORBIDDEN' });
    expect(service.tails, 'expected the log not to be read').toEqual([]);

    expect((await get('/machine/status')).status).toBe(200);
  });

  it('accepts a restart and a service action', async () => {
    const service = new FakeMachineService();
    const app = mount(service);
    const restart = await app.handle(
      new Request('http://localhost/machine/restart', { method: 'POST' })
    );
    expect(restart.status).toBe(202);
    expect(await restart.json()).toEqual({ accepted: true, outcome: 'restarting-detached' });

    const install = await app.handle(
      new Request('http://localhost/machine/service', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'install' }),
      })
    );
    expect(install.status).toBe(202);
    // A code and the unit it names, not a sentence: the hub does not know the
    // locale of the browser that asked.
    expect(await install.json()).toEqual({
      accepted: true,
      outcome: 'service-installed',
      unit: 'mangostudio.service',
    });
    expect(service.actions).toEqual(['restart', 'install']);

    const bogus = await app.handle(
      new Request('http://localhost/machine/service', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'enable' }),
      })
    );
    expect(bogus.status).toBe(422);
  });

  it('writes the config and refuses off-machine', async () => {
    const service = new FakeMachineService();
    const app = mount(service);
    const body = { environments: { installsEnabled: true as const } };
    const ok = await app.handle(
      new Request('http://localhost/machine/config', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
    );
    expect(ok.status).toBe(200);
    expect(Value.Check(MachineConfigWriteResponseSchema, await ok.json())).toBe(true);
    expect(service.configWrites).toEqual([body]);

    service.refuseWith = new MachineActionBlockedError({
      allowed: false,
      reasons: ['client-not-loopback'],
    });
    const refused = await app.handle(
      new Request('http://localhost/machine/config', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
    );
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ code: 'PERMISSION_DENIED' });

    const bogus = await app.handle(
      new Request('http://localhost/machine/config', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ environments: { installsEnabled: false } }),
      })
    );
    expect(bogus.status).toBe(422);
  });

  it('maps a guard refusal to 403 with the reasons, and an unavailable action to 409', async () => {
    const service = new FakeMachineService();
    const app = mount(service);
    service.refuseWith = new MachineActionBlockedError({
      allowed: false,
      reasons: ['client-not-loopback'],
    });
    const blocked = await app.handle(
      new Request('http://localhost/machine/restart', { method: 'POST' })
    );
    expect(blocked.status).toBe(403);
    expect(await blocked.json()).toMatchObject({
      code: 'PERMISSION_DENIED',
      details: { reasons: 'client-not-loopback' },
    });

    service.refuseWith = new MachineActionUnavailableError('foreground', 'mangostudio restart');
    const unavailable = await app.handle(
      new Request('http://localhost/machine/restart', { method: 'POST' })
    );
    expect(unavailable.status).toBe(409);
    expect(await unavailable.json()).toMatchObject({
      code: 'UNSUPPORTED',
      details: { reason: 'foreground', command: 'mangostudio restart' },
    });
  });
});

async function readSSEEvents(response: Response): Promise<UpgradeStreamEvent[]> {
  return (await response.text())
    .split('\n')
    .filter((line) => line.startsWith('data: '))
    .map((line) => JSON.parse(line.slice('data: '.length)) as UpgradeStreamEvent);
}

describe('POST /machine/upgrade', () => {
  it('refuses a non-loopback caller behind a trusted proxy with 403', async () => {
    const service = new FakeMachineService();
    service.refuseWith = new MachineActionBlockedError({
      allowed: false,
      reasons: ['client-not-loopback'],
    });
    const app = mount(service, { trustProxy: true });

    const response = await app.handle(
      new Request('http://localhost/machine/upgrade', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-forwarded-for': '127.0.0.1, 203.0.113.5',
        },
        body: JSON.stringify({}),
      })
    );

    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({
      code: 'PERMISSION_DENIED',
      details: { reasons: 'client-not-loopback' },
    });
    expect(service.upgradeCalls).toEqual([{ body: {}, clientIp: '203.0.113.5' }]);
  });

  it('reports a delegate origin as 409 with the command to run instead', async () => {
    const service = new FakeMachineService();
    service.refuseWith = new UpgradeUnavailableError(
      'package-manager',
      'bun add -g mangostudio@latest'
    );
    const app = mount(service);

    const response = await app.handle(
      new Request('http://localhost/machine/upgrade', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      })
    );

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      code: 'UNSUPPORTED',
      details: { reason: 'package-manager', command: 'bun add -g mangostudio@latest' },
    });
  });

  it('reports a second concurrent upgrade as 409 with reason in-progress', async () => {
    const service = new FakeMachineService();
    service.refuseWith = new UpgradeUnavailableError('in-progress', 'mangostudio status');
    const app = mount(service);

    const response = await app.handle(
      new Request('http://localhost/machine/upgrade', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      })
    );

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      code: 'UNSUPPORTED',
      details: { reason: 'in-progress', command: 'mangostudio status' },
    });
  });

  it('streams a self origin as SSE, ending with the done event', async () => {
    const service = new FakeMachineService();
    const app = mount(service);

    const response = await app.handle(
      new Request('http://localhost/machine/upgrade', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ channel: 'stable', restart: false }),
      })
    );

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/event-stream');
    const events = await readSSEEvents(response);
    expect(events.map((event) => event.type)).toEqual(['stage', 'done']);
    expect(events.at(-1)).toMatchObject({ type: 'done', outcome: 'upgraded' });
    expect(service.upgradeCalls).toEqual([
      { body: { channel: 'stable', restart: false }, clientIp: 'unknown' },
    ]);
  });

  it('rejects a body with an unknown field', async () => {
    const service = new FakeMachineService();
    const app = mount(service);

    const response = await app.handle(
      new Request('http://localhost/machine/upgrade', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ force: true }),
      })
    );

    expect(response.status).toBe(422);
  });
});

describe('parseDoctorSections', () => {
  it('reads a comma list, ignores blanks, and refuses unknown names', () => {
    expect(parseDoctorSections(undefined)).toEqual([]);
    expect(parseDoctorSections(' environments, ,library ')).toEqual(['environments', 'library']);
    expect(parseDoctorSections('mcp')).toBeNull();
  });
});
