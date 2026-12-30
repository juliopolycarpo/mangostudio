/**
 * The machine page reads three independent queries and offers two actions.
 * What it must never do is hide the way forward: a refused action shows the
 * command to type, and an accepted one says the server is going away.
 */

import { afterEach, describe, expect, it } from 'bun:test';

import { en } from '@mangostudio/shared/i18n';
import type {
  MachineCheck,
  MachineDoctorReport,
  MachineLogTail,
  MachineStatus,
} from '@mangostudio/shared/machine';
import type { MachineUpdateStatus } from '@mangostudio/shared/updates';
import userEvent from '@testing-library/user-event';

import { MachinePage } from '../../../../src/features/environments/machine/components/MachinePage';
import { render, screen, waitFor, within } from '../../../support/harness/render';
import { installFetchScenario } from '../../../support/mocks/create-fetch-scenario';

const STATUS: MachineStatus = {
  hub: {
    running: true,
    pid: 42,
    port: 3001,
    host: '127.0.0.1',
    url: 'http://127.0.0.1:3001',
    startedAt: 1_000,
    uptimeMs: 65_000,
    logFile: '/home/j/.mango/logs/server-1.log',
    version: '0.1.1',
    buildSha: 'abc1234def',
    health: 'ok',
    launch: 'detached',
  },
  service: {
    schemaVersion: 1,
    platform: 'linux',
    unitName: 'mangostudio.service',
    installed: false,
    enabled: false,
    running: false,
  },
  runtimeBinary: {
    path: '/home/j/.mango/dist/current/mangostudio-runtime',
    present: true,
    version: '0.1.1',
    versionMatches: true,
    error: null,
  },
  hostSlot: {
    present: false,
    profile: 'full',
    directory: '/home/j/.mango/runtime/host',
    error: null,
  },
  platform: 'linux',
  standalone: true,
  container: false,
  homeDir: '/home/j/.mango',
  logsDir: '/home/j/.mango/logs',
  configFile: '/home/j/.mango/config.toml',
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

const DOCTOR: MachineDoctorReport = {
  checks: [
    { label: 'Config', status: 'ok', detail: '127.0.0.1:3001' },
    { label: 'Runtime binary', status: 'warn', detail: 'version drift' },
  ],
  warnings: 1,
  failures: 0,
};

const LOGS: MachineLogTail = {
  file: '/home/j/.mango/logs/server-1.log',
  lines: ['[api] MangoStudio API running on http://localhost:3001'],
  truncated: false,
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
    latestVersion: '0.1.1',
    updateAvailable: false,
    checkedAt: 1_700_000_000_000,
  },
  checksEnabled: true,
  canUpgrade: true,
};

const scenario = installFetchScenario();

function mountScenario(
  status: MachineStatus = STATUS,
  update: MachineUpdateStatus = UPDATE_STATUS,
  doctor: MachineDoctorReport = DOCTOR
) {
  scenario
    .respondWithJson('GET', '/api/machine/status', { body: status })
    .respondWithJson('GET', '/api/machine/doctor', { body: doctor })
    .respondWithJson('GET', '/api/machine/logs?tail=200', { body: LOGS })
    .respondWithJson('GET', '/api/machine/update', { body: update });
}

const LOCALE_STORAGE_KEY = 'mangostudio:locale';

afterEach(() => {
  // Every other test in this file reads English; a leaked locale would make
  // them fail somewhere far from the test that set it.
  localStorage.removeItem(LOCALE_STORAGE_KEY);
});

describe('MachinePage', () => {
  it('renders the hub, service, doctor and log cards from the API', async () => {
    mountScenario();
    render(<MachinePage />);

    const hub = await screen.findByTestId('machine-hub-card');
    expect(within(hub).getByText('Running')).toBeTruthy();
    expect(within(hub).getByText('http://127.0.0.1:3001')).toBeTruthy();
    expect(within(hub).getByText('in the background')).toBeTruthy();
    // Technical values are mono; a phrase is set in the interface font.
    expect(within(hub).getByText('http://127.0.0.1:3001').className).toContain('font-mono');
    expect(within(hub).getByText('in the background').className).not.toContain('font-mono');
    expect(within(hub).getByTestId('machine-hub-health').textContent).toBe('Healthy');

    const service = screen.getByTestId('machine-service-card');
    expect(within(service).getByText('Not installed')).toBeTruthy();
    expect(within(service).getByTestId('machine-service-install')).toBeTruthy();

    await waitFor(() =>
      expect(screen.getByTestId('machine-doctor-summary').textContent).toBe(
        'Warnings: 1, failures: 0'
      )
    );
    expect(screen.getByText('Runtime binary', { selector: 'span' })).toBeTruthy();

    const logs = screen.getByTestId('machine-logs');
    await waitFor(() => expect(within(logs).getByText(/MangoStudio API running/)).toBeTruthy());
  });

  it('shows the copyable command and the guard sentence when the API refuses', async () => {
    mountScenario({
      ...STATUS,
      actions: {
        guard: { allowed: false, reasons: ['client-not-loopback'] },
        restart: { available: false, command: 'mangostudio restart', reason: 'guard' },
        installService: {
          available: false,
          command: 'mangostudio service install',
          reason: 'guard',
        },
        uninstallService: {
          available: false,
          command: 'mangostudio service uninstall',
          reason: 'guard',
        },
      },
    });
    render(<MachinePage />);

    const refused = await screen.findByTestId('machine-restart-refused');
    expect(refused.textContent).toContain('was not opened from the machine the hub runs on');
    expect(within(refused).getByText('mangostudio restart')).toBeTruthy();
    expect(screen.queryByTestId('machine-restart')).toBeNull();
  });

  it('explains a refused log tail instead of showing an error', async () => {
    scenario
      .respondWithJson('GET', '/api/machine/status', { body: STATUS })
      .respondWithJson('GET', '/api/machine/doctor', { body: DOCTOR })
      .respondWithJson('GET', '/api/machine/logs?tail=200', {
        status: 403,
        body: {
          error: 'not local',
          code: 'PERMISSION_DENIED',
          details: { reasons: 'client-not-loopback' },
        },
      })
      .respondWithJson('GET', '/api/machine/update', { body: UPDATE_STATUS });
    render(<MachinePage />);
    const refused = await screen.findByTestId('machine-logs-refused');
    expect(refused.textContent).toContain('was not opened from the machine the hub runs on');
    expect(refused.textContent).toContain('mangostudio logs');
  });

  it("words an accepted action in the reader's locale, not the hub's", async () => {
    // The API answers with a code; the sentence is the page's to choose. A
    // response rendered verbatim would be English here.
    localStorage.setItem(LOCALE_STORAGE_KEY, 'pt-BR');
    mountScenario();
    scenario.respondWithJson('POST', '/api/machine/service', {
      status: 202,
      body: { accepted: true, outcome: 'service-installed-handover', unit: 'mangostudio.service' },
    });
    render(<MachinePage />);
    const user = userEvent.setup();

    await user.click(await screen.findByTestId('machine-service-install'));
    const dialog = screen.getByRole('dialog', { name: 'Instalar o serviço?' });
    await user.click(within(dialog).getByRole('button', { name: 'Continuar' }));

    await waitFor(() =>
      expect(screen.getByTestId('machine-notice').textContent).toContain(
        'mangostudio.service instalado. Entregando o lugar a ele agora'
      )
    );
  });

  it("words a refused action in the reader's locale too", async () => {
    localStorage.setItem(LOCALE_STORAGE_KEY, 'pt-BR');
    mountScenario();
    // The status said restart was available; by the time the POST lands the
    // hub is in a terminal, so the refusal arrives with the response.
    scenario.respondWithJson('POST', '/api/machine/restart', {
      status: 409,
      body: {
        error: 'The server was started in a terminal, which owns its lifecycle.',
        code: 'UNSUPPORTED',
        details: { reason: 'foreground', command: 'mangostudio restart' },
      },
    });
    render(<MachinePage />);
    const user = userEvent.setup();

    await user.click(await screen.findByTestId('machine-restart'));
    const dialog = screen.getByRole('dialog', { name: 'Reiniciar o MangoStudio?' });
    await user.click(within(dialog).getByRole('button', { name: 'Continuar' }));

    // The API's own sentence for this is English; the code is what travels.
    await waitFor(() =>
      expect(document.body.textContent).toContain('O servidor foi iniciado em um terminal')
    );
  });

  describe('doctor rows with keys', () => {
    // What a hub that has keyed its core checks sends: English prose beside the
    // key, so a reader without the key still has something to show.
    const KEYED_DOCTOR: MachineDoctorReport = {
      checks: [
        {
          label: 'Runtime binary',
          labelKey: 'core.label.runtimeBinary',
          status: 'warn',
          detail: 'v0.9.0 does not match hub v1.0.0; reinstall so both come from one release',
          detailKey: 'core.detail.runtimeBinaryMismatch',
          params: { version: '0.9.0', hubVersion: '1.0.0' },
        },
        {
          label: 'Frontend',
          labelKey: 'core.label.frontend',
          status: 'ok',
          detail: '/app (present)',
          detailKey: 'core.detail.frontendPresent',
          params: { path: '/app' },
        },
      ],
      warnings: 1,
      failures: 0,
    };

    it('words a keyed row in the reader locale and keeps its params', async () => {
      localStorage.setItem(LOCALE_STORAGE_KEY, 'pt-BR');
      mountScenario(STATUS, UPDATE_STATUS, KEYED_DOCTOR);
      render(<MachinePage />);

      const doctor = await screen.findByTestId('machine-doctor');
      await waitFor(() => expect(within(doctor).getByText('Binário do runtime')).toBeTruthy());
      expect(doctor.textContent).toContain(
        'v0.9.0 não corresponde ao hub v1.0.0; reinstale para que ambos venham da mesma versão'
      );
      expect(doctor.textContent).toContain('/app (presente)');
      expect(doctor.textContent).not.toContain('does not match hub');
    });

    it('words a keyed row in English from the dictionary', async () => {
      mountScenario(STATUS, UPDATE_STATUS, KEYED_DOCTOR);
      render(<MachinePage />);

      const doctor = await screen.findByTestId('machine-doctor');
      await waitFor(() =>
        expect(doctor.textContent).toContain(
          'v0.9.0 does not match hub v1.0.0; reinstall so both come from one release'
        )
      );
    });

    it('shows the hub English for a key this build does not know, and for a row with no keys', async () => {
      localStorage.setItem(LOCALE_STORAGE_KEY, 'pt-BR');
      mountScenario(STATUS, UPDATE_STATUS, {
        checks: [
          // A newer hub's key: nothing in the dictionary to render it from.
          {
            label: 'Quantum flux',
            labelKey: 'core.label.quantumFlux',
            status: 'warn',
            detail: 'flux drifted by 3 units',
            detailKey: 'core.detail.quantumFlux',
            params: { units: '3' },
          },
          // A section that has not been keyed yet.
          { label: 'ChatGPT secrets', status: 'ok', detail: 'secret store reachable' },
        ],
        warnings: 1,
        failures: 0,
      });
      render(<MachinePage />);

      const doctor = await screen.findByTestId('machine-doctor');
      await waitFor(() => expect(doctor.textContent).toContain('Quantum flux'));
      expect(doctor.textContent).toContain('flux drifted by 3 units');
      expect(doctor.textContent).toContain('ChatGPT secrets');
      expect(doctor.textContent).toContain('secret store reachable');
      expect(doctor.textContent).not.toContain('core.label');
      expect(doctor.textContent).not.toContain('core.detail');
    });

    it('falls back to the hub English when a known key lacks a param its text needs', async () => {
      localStorage.setItem(LOCALE_STORAGE_KEY, 'pt-BR');
      mountScenario(STATUS, UPDATE_STATUS, {
        checks: [
          {
            label: 'Runtime binary',
            labelKey: 'core.label.runtimeBinary',
            status: 'warn',
            detail: 'v0.9.0 does not match hub v1.0.0; reinstall so both come from one release',
            detailKey: 'core.detail.runtimeBinaryMismatch',
            params: { version: '0.9.0' },
          },
        ],
        warnings: 1,
        failures: 0,
      });
      render(<MachinePage />);

      const doctor = await screen.findByTestId('machine-doctor');
      await waitFor(() => expect(within(doctor).getByText('Binário do runtime')).toBeTruthy());
      expect(doctor.textContent).toContain('v0.9.0 does not match hub v1.0.0');
      expect(doctor.textContent).not.toContain('{hubVersion}');
    });

    it('words a row keyed by a runtime finding code, and its LTS status, in the reader locale', async () => {
      localStorage.setItem(LOCALE_STORAGE_KEY, 'pt-BR');
      mountScenario(STATUS, UPDATE_STATUS, {
        checks: [
          {
            label: 'Node.js',
            status: 'warn',
            detail: 'Version 20.1.0 is superseded LTS and will stop receiving fixes.',
            detailKey: 'outdated-lts',
            params: { version: '20.1.0', ltsStatus: 'lts-superseded' },
          },
        ],
        warnings: 1,
        failures: 0,
      });
      render(<MachinePage />);

      const doctor = await screen.findByTestId('machine-doctor');
      await waitFor(() =>
        expect(doctor.textContent).toContain(
          'A versão 20.1.0 está em LTS substituído e deixará de receber correções.'
        )
      );
      expect(doctor.textContent).not.toContain('superseded LTS');
    });
  });

  describe('doctor rows of the sections beyond the core, in Portuguese', () => {
    // One row per section as the hub sends it: English beside the keys. Each
    // expectation is what the pt-BR templates make of the row's params.
    const SECTION_ROWS: ReadonlyArray<{
      readonly section: string;
      readonly check: MachineCheck;
      readonly label: string;
      readonly detail: string;
    }> = [
      {
        section: 'Installed via',
        check: {
          label: 'Installed via',
          labelKey: 'install.label.installedVia',
          status: 'ok',
          detail:
            'install script · channel stable · legacy layout, run mangostudio upgrade to migrate',
          detailKey: 'install.detail.installedViaLegacy',
          params: { manager: 'install script', channel: 'stable' },
        },
        label: 'Instalado via',
        detail:
          'install script · canal stable · layout legado, execute mangostudio upgrade para migrar',
      },
      {
        section: 'Update',
        check: {
          label: 'Update',
          labelKey: 'update.label.update',
          status: 'warn',
          detail: '0.2.0 available — run: mangostudio upgrade',
          detailKey: 'update.detail.available',
          params: { version: '0.2.0', command: 'mangostudio upgrade' },
        },
        label: 'Atualização',
        detail: '0.2.0 disponível — execute: mangostudio upgrade',
      },
      {
        section: 'Cursor connector',
        check: {
          label: 'Cursor connector',
          labelKey: 'cursor.label.connector',
          status: 'warn',
          detail: 'Deprecated provider.',
          detailKey: 'cursor.detail.deprecated',
        },
        label: 'Conector Cursor',
        detail:
          'Provedor descontinuado. Use o runner Cursor CLI no seletor de runner do chat; esta chave não executa mais turnos.',
      },
      {
        section: 'ChatGPT tokens',
        check: {
          label: 'ChatGPT tokens',
          labelKey: 'chatgpt.label.tokens',
          status: 'warn',
          detail: '****.com (plus) — access token expired 5m ago (refreshes on next use)',
          detailKey: 'chatgpt.detail.tokensExpired',
          params: { account: '****.com (plus)', duration: '5m' },
        },
        label: 'Tokens do ChatGPT',
        detail: '****.com (plus) — o token de acesso expirou há 5m (renova no próximo uso)',
      },
      {
        section: 'ChatGPT port',
        check: {
          label: 'ChatGPT port',
          labelKey: 'chatgpt.label.port',
          status: 'ok',
          detail: '1455 free (OAuth sign-in callback)',
          detailKey: 'chatgpt.detail.portFree',
          params: { port: '1455' },
        },
        label: 'Porta do ChatGPT',
        detail: '1455 livre (callback de login OAuth)',
      },
      {
        section: 'Skills source',
        check: {
          label: 'Skills agents',
          labelKey: 'skills.label.agents',
          status: 'ok',
          detail: '/home/u/.agents/skills — 3 skills (source disabled)',
          detailKey: 'skills.detail.sourceCountDisabledMany',
          params: { dir: '/home/u/.agents/skills', count: '3' },
        },
        label: 'Skills agents',
        detail: '/home/u/.agents/skills — 3 skills (fonte desativada)',
      },
      {
        section: 'Skill',
        check: {
          label: 'Skill agents:shared',
          labelKey: 'skills.label.skill',
          status: 'warn',
          detail: 'shadowed by mango source (higher precedence)',
          detailKey: 'skills.detail.shadowed',
          params: { key: 'agents:shared', source: 'mango' },
        },
        label: 'Skill agents:shared',
        detail: 'sobreposta pela fonte mango (maior precedência)',
      },
      {
        section: 'MCP command',
        check: {
          label: 'MCP github command',
          labelKey: 'mcp.label.command',
          status: 'fail',
          detail: 'npx not found on PATH (spawn would ENOENT)',
          detailKey: 'mcp.detail.commandNotFound',
          params: { slug: 'github', command: 'npx' },
        },
        label: 'Comando do MCP github',
        detail: 'npx não encontrado no PATH (o início falharia com ENOENT)',
      },
      {
        section: 'MCP server',
        check: {
          label: 'MCP github',
          labelKey: 'mcp.label.server',
          status: 'ok',
          detail: 'stdio, disabled',
          detailKey: 'mcp.detail.serverDisabled',
          params: { slug: 'github', transport: 'stdio' },
        },
        label: 'MCP github',
        detail: 'stdio, desativado',
      },
      {
        section: 'Library locations',
        check: {
          label: 'locations',
          labelKey: 'library.label.locations',
          status: 'warn',
          detail: '2 of 3 present, 1 writable',
          detailKey: 'library.detail.locationsSomeWritable',
          params: { present: '2', supported: '3', writable: '1' },
        },
        label: 'locais',
        detail: '2 de 3 presentes, 1 graváveis',
      },
      {
        section: 'Environments, a finding',
        check: {
          label: 'Node.js',
          labelKey: 'env.label.tool',
          status: 'fail',
          detail: 'Node.js was not found on PATH or in any well-known location.',
          detailKey: 'not-found',
          params: { runtime: 'Node.js', tool: 'Node.js' },
        },
        label: 'Node.js',
        detail: 'Node.js não foi encontrado no PATH nem nos locais conhecidos.',
      },
      {
        section: 'Environments, an install with no version',
        check: {
          label: 'Bun',
          labelKey: 'env.label.tool',
          status: 'ok',
          detail: 'version unknown  /usr/bin/bun',
          detailKey: 'env.detail.versionUnknownAndPath',
          params: { tool: 'Bun', path: '/usr/bin/bun' },
        },
        label: 'Bun',
        detail: 'versão desconhecida  /usr/bin/bun',
      },
      {
        section: 'Environments, versions managed',
        check: {
          label: 'Volta',
          labelKey: 'env.label.tool',
          status: 'ok',
          detail: '2.0.0  2 versions managed',
          detailKey: 'env.detail.managerVersionManagedMany',
          params: { tool: 'Volta', version: '2.0.0', count: '2' },
        },
        label: 'Volta',
        detail: '2.0.0  2 versões gerenciadas',
      },
    ];

    it.each(SECTION_ROWS.map((entry) => [entry.section, entry] as const))(
      'words the %s row from the pt-BR templates',
      async (_section, entry) => {
        localStorage.setItem(LOCALE_STORAGE_KEY, 'pt-BR');
        mountScenario(STATUS, UPDATE_STATUS, {
          checks: [entry.check],
          warnings: entry.check.status === 'warn' ? 1 : 0,
          failures: entry.check.status === 'fail' ? 1 : 0,
        });
        render(<MachinePage />);

        const doctor = await screen.findByTestId('machine-doctor');
        await waitFor(() => expect(within(doctor).getByText(entry.label)).toBeTruthy());
        expect(doctor.textContent).toContain(entry.detail);
        expect(doctor.textContent).not.toContain(entry.check.detail);
      }
    );
  });

  it('confirms a restart, posts it, and announces the hand-over', async () => {
    mountScenario();
    scenario.respondWithJson('POST', '/api/machine/restart', {
      status: 202,
      body: { accepted: true, outcome: 'restarting-detached' },
    });
    render(<MachinePage />);
    const user = userEvent.setup();

    await user.click(await screen.findByTestId('machine-restart'));
    const dialog = screen.getByRole('dialog', { name: 'Restart MangoStudio?' });
    expect(dialog.textContent).toContain('mangostudio restart');
    await user.click(within(dialog).getByRole('button', { name: 'Continue' }));

    await waitFor(() =>
      expect(screen.getByTestId('machine-notice').textContent).toContain(
        'Restarting in the background.'
      )
    );
    const posts = scenario.fetchMock.mock.calls.filter(
      ([, init]) => init?.method?.toUpperCase() === 'POST'
    );
    expect(posts).toHaveLength(1);
  });

  it.each([
    ['restart', 'restarting-detached'],
    ['restart', 'restarting-service'],
    ['service-install', 'service-installed-handover'],
  ])('drops the %s banner (%s) once another process answers', async (action, outcome) => {
    mountScenario();
    const path = action === 'restart' ? '/api/machine/restart' : '/api/machine/service';
    scenario.respondWithJson('POST', path, {
      status: 202,
      body: { accepted: true, outcome, unit: 'mangostudio.service' },
    });
    render(<MachinePage />);
    const user = userEvent.setup();

    await user.click(await screen.findByTestId(`machine-${action}`));
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Continue' }));
    // The same process is still answering, so the banner stays.
    await screen.findByTestId('machine-notice');

    scenario.respondWithJson('GET', '/api/machine/status', {
      body: { ...STATUS, hub: { ...STATUS.hub, pid: 43 } },
    });
    await user.click(screen.getByRole('button', { name: en.environments.actions.refresh }));

    await waitFor(() => expect(screen.queryByTestId('machine-notice')).toBeNull());
  });

  it('shows what installed the hub and the release checker last answer', async () => {
    mountScenario();
    render(<MachinePage />);

    const card = await screen.findByTestId('machine-update-card');
    expect(within(card).getByText('Installed via')).toBeTruthy();
    expect(within(card).getByText('Install script')).toBeTruthy();
    expect(within(card).getByText('Up to date (0.1.1)')).toBeTruthy();
  });

  it('shows the configured channel, not the build-origin channel installedVia carries', async () => {
    // A stable build configured for canary must show "Canary" here — the
    // channel an upgrade would actually target — not "Stable" (this build's
    // own origin), which used to be the only channel the card could read.
    mountScenario(STATUS, { ...UPDATE_STATUS, channel: 'canary' });
    render(<MachinePage />);

    const card = await screen.findByTestId('machine-update-card');
    expect(within(card).getByText('Canary')).toBeTruthy();
    expect(within(card).queryByText('Stable')).toBeNull();
  });

  it('never sends channel in the upgrade POST body — the server resolves its own effective channel', async () => {
    // installedVia.channel here is 'stable'; sending it would override the
    // operator's configured [updates] channel on the server, which resolves
    // request.channel ?? configuredChannel ?? installedVia.channel.
    mountScenario();
    scenario.respondWithJson('POST', '/api/machine/upgrade', {
      status: 409,
      body: {
        error: 'in progress',
        code: 'UNSUPPORTED',
        details: { reason: 'in-progress', command: 'mangostudio status' },
      },
    });
    render(<MachinePage />);
    const user = userEvent.setup();

    const card = await screen.findByTestId('machine-update-card');
    await user.click(within(card).getByTestId('machine-update-card-action'));
    // The dialog is a lazy chunk: it arrives after the click.
    const dialog = await screen.findByRole('dialog', { name: 'Upgrade to 0.1.1?' });
    await user.click(within(dialog).getByRole('button', { name: 'Upgrade' }));

    await waitFor(() => {
      const posts = scenario.fetchMock.mock.calls.filter(([input]) =>
        // eslint-disable-next-line @typescript-eslint/no-base-to-string -- The mock records the request target using JavaScript string conversion.
        String(input).includes('/api/machine/upgrade')
      );
      expect(posts.length).toBeGreaterThan(0);
    });
    const upgradeCall = scenario.fetchMock.mock.calls.find(([input]) =>
      // eslint-disable-next-line @typescript-eslint/no-base-to-string -- The mock records the request target using JavaScript string conversion.
      String(input).includes('/api/machine/upgrade')
    );
    const body = JSON.parse((upgradeCall?.[1]?.body as string) ?? '{}') as Record<string, unknown>;
    expect(body).not.toHaveProperty('channel');

    // Same response also exercises the 'in-progress' refusal reason's i18n
    // string, end to end through the dialog that renders it.
    const progressDialog = await screen.findByRole('dialog', { name: 'Upgrade' });
    await waitFor(() =>
      expect(progressDialog.textContent).toContain(
        'Another upgrade is already running from this hub.'
      )
    );
  });

  it('shows the guard reasons, not a blank dialog, when a remote signed-in user is refused with 403', async () => {
    // The loopback guard's 403 carries `details.reasons`, not `details.reason`
    // (the upgrade-specific enum) — the dialog must fall back to those
    // instead of rendering nothing.
    mountScenario();
    scenario.respondWithJson('POST', '/api/machine/upgrade', {
      status: 403,
      body: {
        error: 'blocked',
        code: 'PERMISSION_DENIED',
        details: { reasons: 'client-not-loopback' },
      },
    });
    render(<MachinePage />);
    const user = userEvent.setup();

    const card = await screen.findByTestId('machine-update-card');
    await user.click(within(card).getByTestId('machine-update-card-action'));
    const confirmDialog = await screen.findByRole('dialog', { name: 'Upgrade to 0.1.1?' });
    await user.click(within(confirmDialog).getByRole('button', { name: 'Upgrade' }));

    // The confirm step's dialog unmounts once `confirmed` flips; the progress
    // view mounts its own dialog (aria-label is the plain "Upgrade" title,
    // not the confirm step's formatted question).
    const progressDialog = await screen.findByRole('dialog', { name: 'Upgrade' });
    await waitFor(() =>
      expect(progressDialog.textContent).toContain(
        'This page was not opened from the machine the hub runs on.'
      )
    );
  });

  // The supervisor not being reachable is something the person can fix (open a
  // desktop session, enable linger), so the notice is a warning, and the refusal
  // under it must not say again that the service manager could not be asked.
  it('words a fixable service error as a warning and does not repeat it as a refusal', async () => {
    mountScenario({
      ...STATUS,
      service: {
        ...STATUS.service,
        error: 'Failed to connect to bus: No medium found',
        errorCode: 'no-session-bus',
      },
      actions: {
        ...STATUS.actions,
        installService: {
          available: false,
          command: 'mangostudio service install',
          reason: 'service-unreadable',
        },
      },
    });
    render(<MachinePage />);

    const notice = await screen.findByTestId('machine-service-error');
    expect(notice.className).toContain('bg-warning-subtle');
    expect(notice.className).not.toContain('bg-danger-subtle');
    // The supervisor was not asked, so the headline does not claim the unit is
    // absent; it says the state could not be checked.
    const service = screen.getByTestId('machine-service-card');
    expect(within(service).getByText(en.environments.machine.service.unknown)).toBeTruthy();
    expect(within(service).queryByText(en.environments.machine.service.notInstalled)).toBeNull();

    const refused = screen.getByTestId('machine-service-install-refused');
    expect(refused.textContent).not.toContain(
      en.environments.machine.actions.reasons['service-unreadable']
    );
    // The way forward stays: the command to type instead.
    expect(within(refused).getByText('mangostudio service install')).toBeTruthy();
  });

  it('keeps an error the supervisor printed for itself as a failure', async () => {
    mountScenario({
      ...STATUS,
      service: { ...STATUS.service, error: 'Unit mangostudio.service could not be loaded' },
    });
    render(<MachinePage />);

    const notice = await screen.findByTestId('machine-service-error');
    expect(notice.className).toContain('bg-danger-subtle');
  });

  it('shows a translated "check failed" sentence, keeping the server’s own text as a title', async () => {
    // check.error is the release host's own text, in whatever language it
    // answered in — worth keeping for a hover, but not fit as the row's
    // visible sentence.
    mountScenario(STATUS, {
      ...UPDATE_STATUS,
      check: {
        channel: 'stable',
        currentVersion: '0.1.1',
        updateAvailable: false,
        checkedAt: 1_700_000_000_000,
        error: 'ECONNRESET fetching release index',
      },
    });
    render(<MachinePage />);

    const card = await screen.findByTestId('machine-update-card');
    const latestValue = within(card).getByText('Check failed');
    expect(latestValue.getAttribute('title')).toBe('ECONNRESET fetching release index');
    expect(within(card).queryByText('ECONNRESET fetching release index')).toBeNull();
  });
});
