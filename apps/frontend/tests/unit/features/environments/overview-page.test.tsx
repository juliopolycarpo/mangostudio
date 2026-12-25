/**
 * The overview combines environment entities with summaries of the diagnostic tabs.
 *
 * That independence is the whole design, so it is what these assert: the
 * sections arrive from the real query layer, the health numbers match what the
 * cards themselves would say, and a section whose data never loads costs
 * exactly its own block.
 */

import { describe, expect, it } from 'bun:test';

import type { Environment } from '@mangostudio/shared/environments';
import { en } from '@mangostudio/shared/i18n';
import type { MachineStatus } from '@mangostudio/shared/machine';
import userEvent from '@testing-library/user-event';

import { OverviewPage } from '../../../../src/features/environments/components/OverviewPage';
import { localEnvironment } from '../../../support/fixtures/local-environment';
import {
  fireEvent,
  flushAsyncRender,
  screen,
  waitFor,
  within,
} from '../../../support/harness/render';
import { renderWithRouter } from '../../../support/harness/render-with-router';
import { installFetchScenario } from '../../../support/mocks/create-fetch-scenario';
import { fullCoverage, instance, resource, TARGETS } from '../library/fixtures';
import { agentCliStatus, installation, mangostudioStatus, runtimeStatus } from './fixtures';

const scenario = installFetchScenario();

const ENVIRONMENTS: Environment[] = [
  localEnvironment({
    status: {
      state: 'connected',
      manifest: {
        platform: 'linux',
        arch: 'x64',
        pathStyle: 'posix',
        homeDir: '/home/dev',
        shells: ['bash'],
        git: { available: true, version: '2.47.0' },
        features: {
          tools: true,
          git: true,
          probing: true,
          mcp: true,
          library: true,
          checkpoints: true,
        },
      },
    },
  }),
  {
    id: 'remote-dev',
    name: 'Remote dev',
    transportKind: 'stdio',
    config: {},
    enabled: true,
    allowInstalls: false,
    virtual: false,
    createdAt: 1,
    updatedAt: 1,
    status: { state: 'disconnected' },
  },
];

const AGENTS = [
  agentCliStatus({
    targetId: 'claude',
    id: 'claude',
    health: 'ok',
    authSignal: 'file-present',
    authenticated: true,
    installations: [installation({ path: '/usr/local/bin/claude', version: '2.1.220' })],
    effective: installation({ path: '/usr/local/bin/claude', version: '2.1.220' }),
  }),
  agentCliStatus({
    targetId: 'codex',
    id: 'codex',
    health: 'missing',
    findings: [{ code: 'cli-not-installed', params: { targetId: 'codex' } }],
  }),
];

const RUNTIMES = [
  runtimeStatus({
    id: 'bun',
    health: 'ok',
    installations: [installation({ path: '/home/dev/.bun/bin/bun', version: '1.3.14' })],
    effective: installation({ path: '/home/dev/.bun/bin/bun', version: '1.3.14' }),
  }),
  // The 002 case: found on disk, unreachable from a shell. It is a warning on
  // its card, so it has to be a warning in the rollup too.
  runtimeStatus({
    id: 'node',
    health: 'warn',
    installations: [
      installation({ path: '/opt/node/bin/node', version: '22.13.0', origin: 'well-known' }),
    ],
    findings: [
      {
        code: 'installed-but-not-on-path',
        params: { runtime: 'node', path: '/opt/node/bin/node' },
      },
    ],
  }),
];

/** One skill every target reads, at a version Cursor disagrees on. */
const RESOURCES = [
  resource({
    instances: [
      instance({ locationId: 'agents-skills', contentHash: 'aaa111' }),
      instance({ locationId: 'claude-skills', contentHash: 'aaa111' }),
      instance({ locationId: 'cursor-skills', contentHash: 'bbb222' }),
    ],
    coverage: fullCoverage({
      mangostudio: { state: 'present', effectiveLocationId: 'agents-skills' },
      claude: { state: 'present', effectiveLocationId: 'claude-skills' },
      codex: { state: 'present', effectiveLocationId: 'agents-skills' },
      cursor: { state: 'present', effectiveLocationId: 'cursor-skills' },
    }),
    divergence: 'divergent',
  }),
];

/** Enough for the Setup checklist's "hub as a service" row; its own rules live in setup-checklist.test.ts. */
const MACHINE_STATUS: MachineStatus = {
  hub: {
    running: true,
    pid: 42,
    port: 3001,
    host: '127.0.0.1',
    url: 'http://127.0.0.1:3001',
    startedAt: 1_000,
    uptimeMs: 65_000,
    logFile: '/home/dev/.mango/logs/server-1.log',
    version: '0.1.1',
    buildSha: 'abc1234def',
    health: 'ok',
    launch: 'detached',
  },
  service: {
    schemaVersion: 1,
    platform: 'linux',
    unitName: 'mangostudio.service',
    installed: true,
    enabled: true,
    running: true,
  },
  runtimeBinary: {
    path: '/home/dev/.mango/dist/current/mangostudio-runtime',
    present: true,
    version: '0.1.1',
    versionMatches: true,
    error: null,
  },
  hostSlot: {
    present: false,
    profile: 'full',
    directory: '/home/dev/.mango/runtime/host',
    error: null,
  },
  platform: 'linux',
  standalone: true,
  container: false,
  homeDir: '/home/dev/.mango',
  logsDir: '/home/dev/.mango/logs',
  configFile: '/home/dev/.mango/config.toml',
  actions: {
    guard: { allowed: true, reasons: [] },
    restart: { available: true, command: 'mangostudio restart' },
    installService: { available: true, command: 'mangostudio service install' },
    uninstallService: { available: true, command: 'mangostudio service uninstall' },
  },
};

function installOverviewScenario() {
  scenario
    .respondWithJson('GET', '/api/tool-identities', { body: { identities: {} } })
    .respondWithJson('GET', '/api/machine/status', { body: MACHINE_STATUS })
    .respondWithJson('GET', '/api/environments', { body: ENVIRONMENTS })
    .respondWithJson('GET', '/api/environments/agents', { body: AGENTS })
    .respondWithJson('GET', '/api/environments/runtimes', { body: RUNTIMES })
    .respondWithJson('GET', '/api/environments/install/recipes', { body: [] })
    .respondWithJson('GET', '/api/library/resources', {
      body: { resources: RESOURCES, unreadableEntries: [] },
    })
    .respondWithJson('GET', '/api/library/targets', { body: TARGETS });
}

describe('OverviewPage', () => {
  it('leads with the setup checklist, ahead of the entity and diagnostic sections', async () => {
    installOverviewScenario();

    await renderWithRouter(<OverviewPage />);

    const checklist = await screen.findByTestId('setup-checklist');
    expect(within(checklist).getByText(en.environments.overview.setup.title)).toBeInTheDocument();
    // One row per checklist item, whatever each one's status turns out to be.
    expect(within(checklist).getAllByTestId('setup-row')).toHaveLength(5);

    const environments = await screen.findByTestId('overview-environments');
    expect(
      checklist.compareDocumentPosition(environments) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
  });

  it.each([
    ['done', ['gpt-6'], 'a model key and no agent CLI'],
    ['todo', [], 'neither a model nor an agent CLI'],
  ] as const)('reads the "who answers" row as %s with %j (%s)', async (status, models, _name) => {
    installOverviewScenario();
    scenario
      .respondWithJson('GET', '/api/environments/agents', { body: [mangostudioStatus()] })
      .respondWithJson('GET', '/api/settings/models', {
        body: { textModels: models.map((modelId) => ({ modelId })) },
      });

    await renderWithRouter(<OverviewPage />);

    await waitFor(() => {
      const row = screen
        .getAllByTestId('setup-row')
        .find((candidate) => candidate.getAttribute('data-setup-row') === 'agent');
      expect(row).toHaveAttribute('data-setup-status', status);
    });
  });

  it('surfaces execution targets alongside the diagnostic summaries', async () => {
    installOverviewScenario();

    await renderWithRouter(<OverviewPage />);

    const environments = await screen.findByTestId('overview-environments');
    const cards = within(environments).getAllByTestId('environment-entity-card');
    const local = cards.find(
      (card) => card.getAttribute('data-environment-id') === 'local'
    ) as HTMLElement;
    const remote = cards.find(
      (card) => card.getAttribute('data-environment-id') === 'remote-dev'
    ) as HTMLElement;
    expect(local).toBeDefined();
    expect(remote).toBeDefined();
    expect(within(local).getByRole('heading', { name: 'Local' })).toBeInTheDocument();
    expect(within(local).getByText('Connected')).toBeInTheDocument();
    expect(within(local).getByText('Git 2.47.0')).toBeInTheDocument();
    expect(within(local).getByText('Checkpoints')).toBeInTheDocument();
    // RUNTIMES' node is found but not effective (the 002 shadowing case), so
    // the summary line names it as not installed rather than dropping it —
    // Bun is effective and reads its version normally.
    expect(await within(local).findByTestId('environment-toolchain-summary')).toHaveTextContent(
      'Node not installed · Bun 1.3.14'
    );
    // Nothing probed remote-dev, and the summary never probes on its own, so
    // its card has no line — a sleeping machine must not wake just because
    // its card is on screen.
    expect(within(remote).queryByTestId('environment-toolchain-summary')).not.toBeInTheDocument();
    expect(within(remote).getByRole('button', { name: 'Connect' })).toBeInTheDocument();
    expect(within(remote).getByRole('button', { name: 'Edit name' })).toBeInTheDocument();
    expect(within(remote).getByRole('button', { name: 'Remove' })).toBeInTheDocument();

    const agents = await screen.findByTestId('overview-agents');
    expect(within(agents).getAllByTestId('overview-agent-card')).toHaveLength(2);
    expect(within(agents).getByRole('heading', { name: 'Claude Code' })).toBeInTheDocument();

    const toolchains = screen.getByTestId('overview-toolchains');
    await waitFor(() => {
      expect(within(toolchains).getAllByTestId('overview-toolchain-card')).toHaveLength(2);
    });
    // The effective binary's version, not the newest one installed.
    expect(within(toolchains).getByText('1.3.14')).toBeInTheDocument();

    const library = screen.getByTestId('overview-library');
    await waitFor(() => {
      expect(within(library).getAllByTestId('library-coverage-row')).toHaveLength(4);
    });

    // Every section links to the tab it summarizes, so the overview is a way in
    // rather than a dead end.
    expect(
      within(agents).getByRole('link', {
        name: en.environments.overview.open.agents,
      })
    ).toHaveAttribute('href', '/environments/agents');
  });

  it('names both the source and the version once Node itself is the effective binary', async () => {
    const BOTH_EFFECTIVE_RUNTIMES = [
      runtimeStatus({
        id: 'node',
        health: 'ok',
        installations: [
          installation({
            path: '/home/dev/.nvm/versions/node/v20/bin/node',
            version: '20.11.0',
            effective: true,
            pathSource: 'nvm',
          }),
        ],
      }),
      runtimeStatus({
        id: 'bun',
        health: 'ok',
        installations: [
          installation({ path: '/home/dev/.bun/bin/bun', version: '1.3.14', effective: true }),
        ],
      }),
    ];
    scenario
      .respondWithJson('GET', '/api/tool-identities', { body: { identities: {} } })
      .respondWithJson('GET', '/api/machine/status', { body: MACHINE_STATUS })
      .respondWithJson('GET', '/api/environments', { body: ENVIRONMENTS })
      .respondWithJson('GET', '/api/environments/agents', { body: AGENTS })
      .respondWithJson('GET', '/api/environments/runtimes', { body: BOTH_EFFECTIVE_RUNTIMES })
      .respondWithJson('GET', '/api/environments/install/recipes', { body: [] })
      .respondWithJson('GET', '/api/library/resources', {
        body: { resources: RESOURCES, unreadableEntries: [] },
      })
      .respondWithJson('GET', '/api/library/targets', { body: TARGETS });

    await renderWithRouter(<OverviewPage />);

    const environments = await screen.findByTestId('overview-environments');
    const local = within(environments)
      .getAllByTestId('environment-entity-card')
      .find((card) => card.getAttribute('data-environment-id') === 'local') as HTMLElement;

    expect(await within(local).findByTestId('environment-toolchain-summary')).toHaveTextContent(
      'Node 20.11.0 (from nvm) · Bun 1.3.14'
    );
  });

  // A cold start that takes seconds is a named step, not a spinner the user has to
  // interpret; the same flag on a settled status must not keep claiming it.
  it.each([
    { state: 'connecting', shown: true },
    { state: 'connected', shown: false },
  ] as const)(
    'shows the handshake line only while connecting (state: $state)',
    async ({ state, shown }) => {
      const remoteBase = ENVIRONMENTS.find((environment) => environment.id === 'remote-dev');
      if (!remoteBase) throw new Error('expected remote fixture');
      const handshaking: Environment = {
        ...remoteBase,
        status: { ...remoteBase.status, state, handshaking: true },
      };
      scenario
        .respondWithJson('GET', '/api/tool-identities', { body: { identities: {} } })
        .respondWithJson('GET', '/api/machine/status', { body: MACHINE_STATUS })
        .respondWithJson('GET', '/api/environments', { body: [ENVIRONMENTS[0], handshaking] })
        .respondWithJson('GET', '/api/environments/agents', { body: AGENTS })
        .respondWithJson('GET', '/api/environments/runtimes', { body: RUNTIMES })
        .respondWithJson('GET', '/api/environments/install/recipes', { body: [] })
        .respondWithJson('GET', '/api/library/resources', {
          body: { resources: RESOURCES, unreadableEntries: [] },
        })
        .respondWithJson('GET', '/api/library/targets', { body: TARGETS });

      await renderWithRouter(<OverviewPage />);

      const remote = await waitFor(() => {
        const card = screen
          .getAllByTestId('environment-entity-card')
          .find((candidate) => candidate.getAttribute('data-environment-id') === 'remote-dev');
        expect(card).toBeDefined();
        return card as HTMLElement;
      });

      const labels = en.environments.entities;
      if (shown) {
        expect(within(remote).getByText(labels.handshakingLabel)).toBeInTheDocument();
        expect(within(remote).getByTestId('environment-handshaking')).toHaveTextContent(
          labels.handshakingHint
        );
      } else {
        expect(within(remote).queryByTestId('environment-handshaking')).not.toBeInTheDocument();
        expect(within(remote).queryByText(labels.handshakingLabel)).not.toBeInTheDocument();
      }
    }
  );

  // A live self-update ends with a deliberate disconnect. Reporting that as an
  // outage would train an operator to treat the working case as a failure.
  it('reads a binary handoff as updating rather than as a dropped connection', async () => {
    const remoteBase = ENVIRONMENTS.find((environment) => environment.id === 'remote-dev');
    if (!remoteBase) throw new Error('expected remote fixture');
    const updating: Environment = {
      ...remoteBase,
      status: { state: 'disconnected', updating: true },
    };
    scenario
      .respondWithJson('GET', '/api/tool-identities', { body: { identities: {} } })
      .respondWithJson('GET', '/api/machine/status', { body: MACHINE_STATUS })
      .respondWithJson('GET', '/api/environments', { body: [ENVIRONMENTS[0], updating] })
      .respondWithJson('GET', '/api/environments/agents', { body: AGENTS })
      .respondWithJson('GET', '/api/environments/runtimes', { body: RUNTIMES })
      .respondWithJson('GET', '/api/environments/install/recipes', { body: [] })
      .respondWithJson('GET', '/api/library/resources', {
        body: { resources: RESOURCES, unreadableEntries: [] },
      })
      .respondWithJson('GET', '/api/library/targets', { body: TARGETS });

    await renderWithRouter(<OverviewPage />);

    const remote = await waitFor(() => {
      const card = screen
        .getAllByTestId('environment-entity-card')
        .find((candidate) => candidate.getAttribute('data-environment-id') === 'remote-dev');
      expect(card).toBeDefined();
      return card as HTMLElement;
    });

    expect(within(remote).getByText(en.environments.entities.status.updating)).toBeInTheDocument();
    expect(
      within(remote).queryByText(en.environments.entities.status.disconnected)
    ).not.toBeInTheDocument();
  });

  // Two records pointing at one serve runtime: the one the runtime refused has
  // to say why, or the card reads as a broken machine the user should restart.
  it('names a runtime already bound to another environment record', async () => {
    const remoteBase = ENVIRONMENTS.find((environment) => environment.id === 'remote-dev');
    if (!remoteBase) throw new Error('expected remote fixture');
    const boundElsewhere: Environment = {
      ...remoteBase,
      status: { state: 'error', errorCode: 'UNAVAILABLE', boundElsewhere: true },
    };
    scenario
      .respondWithJson('GET', '/api/tool-identities', { body: { identities: {} } })
      .respondWithJson('GET', '/api/machine/status', { body: MACHINE_STATUS })
      .respondWithJson('GET', '/api/environments', { body: [ENVIRONMENTS[0], boundElsewhere] })
      .respondWithJson('GET', '/api/environments/agents', { body: AGENTS })
      .respondWithJson('GET', '/api/environments/runtimes', { body: RUNTIMES })
      .respondWithJson('GET', '/api/environments/install/recipes', { body: [] })
      .respondWithJson('GET', '/api/library/resources', {
        body: { resources: RESOURCES, unreadableEntries: [] },
      })
      .respondWithJson('GET', '/api/library/targets', { body: TARGETS });

    await renderWithRouter(<OverviewPage />);

    const remote = await waitFor(() => {
      const card = screen
        .getAllByTestId('environment-entity-card')
        .find((candidate) => candidate.getAttribute('data-environment-id') === 'remote-dev');
      expect(card).toBeDefined();
      return card as HTMLElement;
    });

    expect(
      within(remote).getByText(en.environments.entities.status.boundElsewhere)
    ).toBeInTheDocument();
    expect(within(remote).getByTestId('environment-bound-elsewhere')).toHaveTextContent(
      en.environments.entities.boundElsewhereHint
    );
    expect(
      within(remote).queryByText(en.environments.entities.status.error)
    ).not.toBeInTheDocument();
  });

  // Local has no fallback runtime, so a missing binary is the failure whose
  // fix — a build or a reinstall — the card has to name.
  it('names a missing Local runtime binary on the Local card', async () => {
    const localBase = ENVIRONMENTS.find((environment) => environment.id === 'local');
    if (!localBase) throw new Error('expected local fixture');
    const missingBinary: Environment = {
      ...localBase,
      status: { state: 'error', errorCode: 'UNAVAILABLE', localFailureReason: 'binary-missing' },
    };
    scenario
      .respondWithJson('GET', '/api/tool-identities', { body: { identities: {} } })
      .respondWithJson('GET', '/api/machine/status', { body: MACHINE_STATUS })
      .respondWithJson('GET', '/api/environments', { body: [missingBinary, ENVIRONMENTS[1]] })
      .respondWithJson('GET', '/api/environments/agents', { body: AGENTS })
      .respondWithJson('GET', '/api/environments/runtimes', { body: RUNTIMES })
      .respondWithJson('GET', '/api/environments/install/recipes', { body: [] })
      .respondWithJson('GET', '/api/library/resources', {
        body: { resources: RESOURCES, unreadableEntries: [] },
      })
      .respondWithJson('GET', '/api/library/targets', { body: TARGETS });

    await renderWithRouter(<OverviewPage />);

    const local = await waitFor(() => {
      const card = screen
        .getAllByTestId('environment-entity-card')
        .find((candidate) => candidate.getAttribute('data-environment-id') === 'local');
      expect(card).toBeDefined();
      return card as HTMLElement;
    });

    expect(within(local).getByTestId('local-failure-reason')).toHaveTextContent(
      en.environments.entities.local.reason['binary-missing']
    );
  });

  it('shows a permissions row when the connected machine consents to readonly', async () => {
    const localBase = ENVIRONMENTS.find((environment) => environment.id === 'local');
    if (!localBase) throw new Error('expected local fixture');
    const readonlyLocal: Environment = {
      ...localBase,
      status: {
        state: 'connected',
        manifest: {
          platform: 'linux',
          arch: 'x64',
          pathStyle: 'posix',
          homeDir: '/home/dev',
          shells: [],
          git: { available: true, version: '2.47.0' },
          features: {
            tools: true,
            git: true,
            probing: false,
            mcp: false,
            library: false,
            checkpoints: true,
            fsRead: true,
            fsWrite: false,
            shell: false,
            update: false,
          },
          profile: 'readonly',
        },
      },
    };
    scenario
      .respondWithJson('GET', '/api/tool-identities', { body: { identities: {} } })
      .respondWithJson('GET', '/api/machine/status', { body: MACHINE_STATUS })
      .respondWithJson('GET', '/api/environments', { body: [readonlyLocal, ENVIRONMENTS[1]] })
      .respondWithJson('GET', '/api/environments/local/runtime', {
        body: {
          health: { binaryPath: '/opt/mango studio/mangostudio-runtime', profile: 'readonly' },
          readAt: 1,
          stale: false,
          slotBytes: null,
          actions: [],
        },
      })
      .respondWithJson('GET', '/api/environments/agents', { body: AGENTS })
      .respondWithJson('GET', '/api/environments/runtimes', { body: RUNTIMES })
      .respondWithJson('GET', '/api/environments/install/recipes', { body: [] })
      .respondWithJson('GET', '/api/library/resources', {
        body: { resources: RESOURCES, unreadableEntries: [] },
      })
      .respondWithJson('GET', '/api/library/targets', { body: TARGETS });

    await renderWithRouter(<OverviewPage />);

    const local = await waitFor(() => {
      const card = screen
        .getAllByTestId('environment-entity-card')
        .find((candidate) => candidate.getAttribute('data-environment-id') === 'local');
      expect(card).toBeDefined();
      return card as HTMLElement;
    });

    const permissions = within(local).getByTestId('environment-permissions');
    expect(
      within(permissions).getByText(en.environments.entities.permissions.title)
    ).toBeInTheDocument();
    expect(
      within(permissions).getByText(en.environments.entities.permissions.profile.readonly)
    ).toBeInTheDocument();
    expect(
      within(permissions).getByText(en.environments.entities.permissions.capabilities.fsWrite)
    ).toBeInTheDocument();
    expect(
      within(permissions).getByText(en.environments.entities.permissions.capabilities.shell)
    ).toBeInTheDocument();
    // By the path the runtime reports: the bare name is on no `PATH` over there.
    expect(
      await within(permissions).findByText(
        "'/opt/mango studio/mangostudio-runtime' setup --slot host"
      )
    ).toBeInTheDocument();
    // Shell is one of the denied capabilities, so nothing here can run a command.
    expect(
      within(permissions).queryByText(en.environments.entities.permissions.allowShellHonesty)
    ).not.toBeInTheDocument();

    const remote = screen
      .getAllByTestId('environment-entity-card')
      .find(
        (candidate) => candidate.getAttribute('data-environment-id') === 'remote-dev'
      ) as HTMLElement;
    expect(within(remote).queryByTestId('environment-permissions')).not.toBeInTheDocument();
    expect(within(remote).getByText(en.environments.entities.noManifest)).toBeInTheDocument();
  });

  it('does not read a refusal into a capability the machine simply lacks', async () => {
    const localBase = ENVIRONMENTS.find((environment) => environment.id === 'local');
    if (!localBase) throw new Error('expected local fixture');
    // Full consent on a machine with no git binary. `features.git` is the
    // intersection, so it is false here for a reason nobody chose — listing it
    // as denied would tell the owner they refused something they granted.
    const gitlessLocal: Environment = {
      ...localBase,
      status: {
        state: 'connected',
        manifest: {
          platform: 'linux',
          arch: 'x64',
          pathStyle: 'posix',
          homeDir: '/home/dev',
          shells: ['bash'],
          git: { available: false },
          features: {
            tools: true,
            git: false,
            probing: true,
            mcp: true,
            library: true,
            checkpoints: true,
            fsRead: true,
            fsWrite: true,
            shell: true,
            update: true,
          },
          profile: 'full',
          allow: {
            fsRead: true,
            fsWrite: true,
            shell: true,
            git: true,
            probing: true,
            mcp: true,
            library: true,
            checkpoints: true,
            update: true,
          },
        },
      },
    };
    scenario
      .respondWithJson('GET', '/api/tool-identities', { body: { identities: {} } })
      .respondWithJson('GET', '/api/machine/status', { body: MACHINE_STATUS })
      .respondWithJson('GET', '/api/environments', { body: [gitlessLocal, ENVIRONMENTS[1]] })
      .respondWithJson('GET', '/api/environments/agents', { body: AGENTS })
      .respondWithJson('GET', '/api/environments/runtimes', { body: RUNTIMES })
      .respondWithJson('GET', '/api/environments/install/recipes', { body: [] })
      .respondWithJson('GET', '/api/library/resources', {
        body: { resources: RESOURCES, unreadableEntries: [] },
      })
      .respondWithJson('GET', '/api/library/targets', { body: TARGETS });

    await renderWithRouter(<OverviewPage />);

    const local = await waitFor(() => {
      const card = screen
        .getAllByTestId('environment-entity-card')
        .find((candidate) => candidate.getAttribute('data-environment-id') === 'local');
      expect(card).toBeDefined();
      return card as HTMLElement;
    });

    // Nothing was refused, so there is no permissions row to show at all.
    expect(within(local).queryByTestId('environment-permissions')).not.toBeInTheDocument();
    expect(within(local).queryByText('git')).not.toBeInTheDocument();
  });

  it('renames a persisted execution environment inline', async () => {
    const user = userEvent.setup();
    const renamed = {
      ...ENVIRONMENTS[1],
      name: 'Build host',
      updatedAt: 2,
    };
    installOverviewScenario();
    scenario.respondWithJson('PUT', '/api/environments/remote-dev', { body: renamed });

    await renderWithRouter(<OverviewPage />);

    const remote = await waitFor(() => {
      const card = screen
        .getAllByTestId('environment-entity-card')
        .find((candidate) => candidate.getAttribute('data-environment-id') === 'remote-dev');
      expect(card).toBeDefined();
      return card as HTMLElement;
    });
    await user.click(within(remote).getByRole('button', { name: 'Edit name' }));
    const input = within(remote).getByRole('textbox', { name: 'Environment name' });
    await user.clear(input);
    await user.type(input, 'Build host');
    await user.click(within(remote).getByRole('button', { name: 'Save' }));

    expect(await within(remote).findByRole('heading', { name: 'Build host' })).toBeInTheDocument();
  });

  it('commits an inline rename with Enter and abandons it with Escape', async () => {
    const user = userEvent.setup();
    installOverviewScenario();
    scenario.respondWithJson('PUT', '/api/environments/remote-dev', {
      body: { ...ENVIRONMENTS[1], name: 'Build host', updatedAt: 2 },
    });

    await renderWithRouter(<OverviewPage />);

    const remote = await waitFor(() => {
      const card = screen
        .getAllByTestId('environment-entity-card')
        .find((candidate) => candidate.getAttribute('data-environment-id') === 'remote-dev');
      expect(card).toBeDefined();
      return card as HTMLElement;
    });

    // Escape abandons the edit and restores the persisted name.
    await user.click(within(remote).getByRole('button', { name: 'Edit name' }));
    await user.clear(within(remote).getByRole('textbox', { name: 'Environment name' }));
    await user.type(within(remote).getByRole('textbox', { name: 'Environment name' }), 'Discarded');
    await user.keyboard('{Escape}');
    expect(
      await within(remote).findByRole('heading', { name: ENVIRONMENTS[1]?.name })
    ).toBeInTheDocument();

    // Enter saves without reaching for the mouse, but not the Enter that accepts
    // an IME suggestion.
    await user.click(within(remote).getByRole('button', { name: 'Edit name' }));
    const name = within(remote).getByRole('textbox', { name: 'Environment name' });
    await user.clear(name);
    await user.type(name, 'nihon');
    fireEvent.keyDown(name, { key: 'Enter', isComposing: true });
    await flushAsyncRender();
    expect(name, 'name field after an Enter that accepts a suggestion').toBeInTheDocument();
    await user.clear(name);
    await user.type(
      within(remote).getByRole('textbox', { name: 'Environment name' }),
      'Build host{Enter}'
    );

    expect(await within(remote).findByRole('heading', { name: 'Build host' })).toBeInTheDocument();
  });

  it('counts a tool the shell cannot reach as needing attention', async () => {
    installOverviewScenario();

    await renderWithRouter(<OverviewPage />);

    const rollup = await screen.findByTestId('health-rollup');
    const countFor = (health: string) =>
      within(rollup).getByText(en.environments.status[health as 'ok']).previousElementSibling
        ?.textContent;

    // Two ok (Claude, Bun), one warn (Node found off PATH), one missing (Codex).
    await waitFor(() => expect(countFor('ok')).toBe('2'));
    expect(countFor('warn')).toBe('1');
    expect(countFor('missing')).toBe('1');
    expect(countFor('error')).toBe('0');
    expect(screen.queryByText(en.environments.overview.healthClear)).not.toBeInTheDocument();
  });

  it('reports the worst finding on the card of the agent it belongs to', async () => {
    installOverviewScenario();

    await renderWithRouter(<OverviewPage />);

    const codex = await waitFor(() => {
      const card = screen
        .getAllByTestId('overview-agent-card')
        .find((candidate) => candidate.getAttribute('data-target-id') === 'codex');
      expect(card).toBeDefined();
      return card as HTMLElement;
    });

    expect(within(codex).getByTestId('overview-agent-finding')).toHaveAttribute(
      'data-finding-code',
      'cli-not-installed'
    );
  });

  it('refuses to publish a health count drawn from only one of its two sources', async () => {
    // Every request but the agent probe, which is left unhandled. The rollup
    // spans runtimes and agents, so half of it is not a smaller truth — a
    // rollup that answered from runtimes alone would report every agent as
    // fine by never having asked.
    scenario
      .respondWithJson('GET', '/api/tool-identities', { body: { identities: {} } })
      .respondWithJson('GET', '/api/machine/status', { body: MACHINE_STATUS })
      .respondWithJson('GET', '/api/environments', { body: ENVIRONMENTS })
      .respondWithJson('GET', '/api/environments/runtimes', { body: RUNTIMES })
      .respondWithJson('GET', '/api/environments/install/recipes', { body: [] })
      .respondWithJson('GET', '/api/library/resources', {
        body: { resources: RESOURCES, unreadableEntries: [] },
      })
      .respondWithJson('GET', '/api/library/targets', { body: TARGETS });

    await renderWithRouter(<OverviewPage />);

    const health = await screen.findByTestId('overview-health');
    await waitFor(() => {
      expect(within(health).getByTestId('environments-error')).toBeInTheDocument();
    });
    expect(screen.queryByTestId('health-rollup')).not.toBeInTheDocument();
    expect(screen.queryByText(en.environments.overview.healthClear)).not.toBeInTheDocument();

    // The library numbers do not depend on an agent probe, so they still land.
    const library = screen.getByTestId('overview-library');
    await waitFor(() => {
      expect(within(library).getAllByTestId('library-coverage-row')).toHaveLength(4);
    });
  });

  it('distinguishes a failed library location from a target with no copies', async () => {
    scenario
      .respondWithJson('GET', '/api/tool-identities', { body: { identities: {} } })
      .respondWithJson('GET', '/api/machine/status', { body: MACHINE_STATUS })
      .respondWithJson('GET', '/api/environments', { body: ENVIRONMENTS })
      .respondWithJson('GET', '/api/environments/agents', { body: AGENTS })
      .respondWithJson('GET', '/api/environments/runtimes', { body: RUNTIMES })
      .respondWithJson('GET', '/api/environments/install/recipes', { body: [] })
      .respondWithJson('GET', '/api/library/resources', {
        body: {
          resources: [],
          unreadableEntries: [],
          locationDiagnostics: [{ locationId: 'claude-skills', reason: 'permission-denied' }],
        },
      })
      .respondWithJson('GET', '/api/library/targets', { body: TARGETS });

    await renderWithRouter(<OverviewPage />);
    const rows = await screen.findAllByTestId('library-coverage-row');
    const claude = rows.find((row) => row.dataset.targetId === 'claude');
    const cursor = rows.find((row) => row.dataset.targetId === 'cursor');
    expect(claude).toHaveTextContent(en.library.cellStateShort['scan-incomplete']);
    expect(claude).not.toHaveTextContent(en.environments.overview.libraryNone);
    expect(cursor).toHaveTextContent(en.environments.overview.libraryNone);
  });

  it('costs one section, not the page, when a query fails', async () => {
    // Every request but the library's resource scan, which is left unhandled.
    scenario
      .respondWithJson('GET', '/api/tool-identities', { body: { identities: {} } })
      .respondWithJson('GET', '/api/machine/status', { body: MACHINE_STATUS })
      .respondWithJson('GET', '/api/environments', { body: ENVIRONMENTS })
      .respondWithJson('GET', '/api/environments/agents', { body: AGENTS })
      .respondWithJson('GET', '/api/environments/runtimes', { body: RUNTIMES })
      .respondWithJson('GET', '/api/environments/install/recipes', { body: [] })
      .respondWithJson('GET', '/api/library/targets', { body: TARGETS });

    await renderWithRouter(<OverviewPage />);

    const library = await screen.findByTestId('overview-library');
    await waitFor(() => {
      expect(within(library).getByTestId('environments-error')).toBeInTheDocument();
    });

    // The other three sections are unaffected: a failed library scan says
    // nothing about which agents are installed.
    expect(screen.getAllByTestId('overview-agent-card')).toHaveLength(2);
    expect(screen.getByTestId('health-rollup')).toBeInTheDocument();
  });

  it('does not list tools as missing when the checks for them failed', async () => {
    installOverviewScenario();
    const refused = { status: 500, body: { error: 'injected failure', code: 'INTERNAL' } };
    scenario
      .respondWithJson('GET', '/api/environments/runtimes', refused)
      .respondWithJson('GET', '/api/environments/agents', refused);

    await renderWithRouter(<OverviewPage />);

    // The one check that did answer proves the page has settled.
    await waitFor(() => {
      const statuses = Object.fromEntries(
        screen
          .getAllByTestId('setup-row')
          .map((row) => [row.dataset.setupRow, row.dataset.setupStatus])
      );
      expect(statuses).toEqual({
        git: 'unknown',
        node: 'unknown',
        bun: 'unknown',
        agent: 'unknown',
        'hub-service': 'done',
      });
    });
  });

  it('shows why a machine was not removed inside the dialog that asked', async () => {
    installOverviewScenario();
    scenario.respondWithJson('DELETE', '/api/environments/remote-dev', {
      status: 409,
      body: { error: 'Two chats still use this machine.', code: 'CONFLICT' },
    });
    const user = userEvent.setup();
    await renderWithRouter(<OverviewPage />);
    const card = (await screen.findAllByTestId('environment-entity-card')).find(
      (candidate) => candidate.dataset.environmentId === 'remote-dev'
    );
    if (!card) throw new Error('No card rendered for the remote machine.');

    await user.click(within(card).getByRole('button', { name: en.environments.entities.remove }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: en.environments.entities.remove }));

    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      'Two chats still use this machine.'
    );
  });
});
