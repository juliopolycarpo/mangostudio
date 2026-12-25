/**
 * Runtime lifecycle panel: health summary, WSL actions, and copyable commands.
 */

import { describe, expect, it } from 'bun:test';

import type {
  Environment,
  RuntimeLifecycleView,
  RuntimeManualCommands,
} from '@mangostudio/shared/environments';
import { en } from '@mangostudio/shared/i18n';
import userEvent from '@testing-library/user-event';

import { RuntimeLifecyclePanel } from '../../../../src/features/environments/components/RuntimeLifecyclePanel';
import { formatMessage } from '../../../../src/lib/i18n-format';
import { render, screen, waitFor, within } from '../../../support/harness/render';
import { installFetchScenario } from '../../../support/mocks/create-fetch-scenario';

const scenario = installFetchScenario();
const labels = en.environments.entities.runtime;

const WSL: Environment = {
  id: 'ubuntu-box',
  name: 'Ubuntu',
  transportKind: 'wsl',
  config: { distro: 'Ubuntu' },
  enabled: true,
  allowInstalls: true,
  virtual: false,
  createdAt: 1,
  updatedAt: 1,
  status: { state: 'disconnected' },
};

const VIEW: RuntimeLifecycleView = {
  health: null,
  readAt: null,
  stale: true,
  slotBytes: null,
  actions: ['install', 'reinstall', 'upgrade'],
};

const LINUX_COMMANDS = {
  platformId: 'linux-x64',
  download: 'curl -fsSL https://example.test/runtime -o mangostudio-runtime',
  install: './mangostudio-runtime install',
  setup: './mangostudio-runtime setup --slot remote --profile full --yes',
  serviceInstall: './mangostudio-runtime service install --mode connect',
} as const satisfies RuntimeManualCommands;

const WINDOWS_COMMANDS = {
  platformId: 'windows-x64',
  download: 'curl.exe -fsSL https://example.test/runtime.exe -o mangostudio-runtime.exe',
  verify: 'Get-FileHash .\\mangostudio-runtime.exe',
  install: '.\\mangostudio-runtime.exe install',
  setup: '.\\mangostudio-runtime.exe setup --slot remote --profile full --yes',
  serviceInstall: '.\\mangostudio-runtime.exe service install --mode connect',
} as const satisfies RuntimeManualCommands;

/** Every command the panel prints, top to bottom. */
function printedCommands(): (string | null)[] {
  return [...screen.getByTestId('runtime-lifecycle-panel').querySelectorAll('code')].map(
    (command) => command.textContent
  );
}

describe('RuntimeLifecyclePanel', () => {
  it('renders WSL install actions from the hub view', async () => {
    scenario.respondWithJson('GET', '/api/environments/ubuntu-box/runtime', { body: VIEW });
    render(<RuntimeLifecyclePanel environment={WSL} />);

    await screen.findByTestId('runtime-lifecycle-panel');
    expect(screen.getByText(labels.title)).toBeInTheDocument();
    // No runtime ever answered here: there is no reading that could be out of date.
    expect(screen.getByText(labels.noHealth)).toBeInTheDocument();
    expect(screen.queryByText(labels.stale), 'badge of a machine with no runtime').toBeNull();
    expect(screen.getByRole('button', { name: labels.actions.install })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: labels.actions.reinstall })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: labels.actions.upgrade })).toBeInTheDocument();
  });

  it('shows copyable manual commands for websocket environments', async () => {
    const websocket: Environment = {
      ...WSL,
      id: 'dial-in',
      transportKind: 'websocket',
      config: {},
    };
    scenario.respondWithJson('GET', '/api/environments/dial-in/runtime', {
      body: {
        health: null,
        readAt: null,
        stale: true,
        slotBytes: null,
        actions: [],
        manualCommands: [LINUX_COMMANDS],
      } satisfies RuntimeLifecycleView,
    });
    render(<RuntimeLifecyclePanel environment={websocket} />);

    await waitFor(() => {
      expect(screen.getByText(labels.manual.install)).toBeInTheDocument();
    });
    // In the order they work. The service is not among them: it refuses until
    // the machine has paired, so the pairing panel prints it after that step.
    expect(printedCommands()).toEqual([
      LINUX_COMMANDS.download,
      LINUX_COMMANDS.install,
      LINUX_COMMANDS.setup,
    ]);
    expect(screen.getByTestId('manual-platform')).toHaveTextContent('Linux, x64');
    // Collapsed spaces would break the checksum line when its text is selected.
    expect(screen.getByText(LINUX_COMMANDS.install)).toHaveClass('whitespace-pre-wrap');
  });

  it('shows the live upgrade action for connected websocket and stdio runtimes', async () => {
    for (const [id, transportKind] of [
      ['dial-in-update', 'websocket'],
      ['stdio-update', 'stdio'],
    ] as const) {
      const environment: Environment = {
        ...WSL,
        id,
        transportKind,
        config: {},
        status: { state: 'connected' },
      };
      scenario.respondWithJson('GET', `/api/environments/${id}/runtime`, {
        body: { ...VIEW, actions: ['upgrade'] } satisfies RuntimeLifecycleView,
      });
      const rendered = render(<RuntimeLifecyclePanel environment={environment} />);

      expect(
        await screen.findByRole('button', { name: labels.actions.upgrade })
      ).toBeInTheDocument();
      rendered.unmount();
    }
  });

  // The block is read before a machine has ever paired, which is exactly when
  // the hub cannot know its platform — so it asks rather than hand a Windows
  // user a Linux download.
  it('lets the reader pick the platform of a machine that never connected', async () => {
    const user = userEvent.setup();
    const websocket: Environment = {
      ...WSL,
      id: 'never-paired',
      transportKind: 'websocket',
      config: {},
    };
    scenario.respondWithJson('GET', '/api/environments/never-paired/runtime', {
      body: {
        health: null,
        readAt: null,
        stale: true,
        slotBytes: null,
        actions: [],
        manualCommands: [LINUX_COMMANDS, WINDOWS_COMMANDS],
      } satisfies RuntimeLifecycleView,
    });
    render(<RuntimeLifecyclePanel environment={websocket} />);

    const note = await screen.findByTestId('manual-platform');
    expect(note).toHaveTextContent(labels.manual.platformUnknown);

    await user.click(screen.getByRole('combobox', { name: labels.manual.platformLabel }));
    await user.click(
      await screen.findByRole('option', { name: labels.manual.platforms['windows-x64'] })
    );
    expect(printedCommands()).toEqual([
      WINDOWS_COMMANDS.download,
      WINDOWS_COMMANDS.verify,
      WINDOWS_COMMANDS.install,
      WINDOWS_COMMANDS.setup,
    ]);
  });

  // A runtime too old to re-check tool paths on its own machine leaves a
  // restricted chat containable only lexically, which a symbolic link on that
  // machine defeats. The card is where an operator finds out.
  it('warns when a connected runtime does not enforce path containment', async () => {
    const connected: Environment = { ...WSL, id: 'legacy-peer', status: { state: 'connected' } };
    scenario.respondWithJson('GET', '/api/environments/legacy-peer/runtime', {
      body: { ...VIEW, enforcesPathPolicy: false } satisfies RuntimeLifecycleView,
    });
    render(<RuntimeLifecyclePanel environment={connected} />);

    expect(await screen.findByTestId('runtime-unenforced-containment')).toHaveTextContent(
      labels.unenforcedContainment
    );
  });

  // stdio has no install buttons and may have no health yet. The card still
  // has to say the connected peer will not re-check paths, or the warning
  // exists only for transports that already had something else to show.
  it('warns about unenforced containment even when the card has nothing else', async () => {
    const stdio: Environment = {
      ...WSL,
      id: 'legacy-stdio',
      transportKind: 'stdio',
      config: {},
      status: { state: 'connected' },
    };
    scenario.respondWithJson('GET', '/api/environments/legacy-stdio/runtime', {
      body: {
        health: null,
        readAt: null,
        stale: false,
        slotBytes: null,
        actions: [],
        enforcesPathPolicy: false,
      } satisfies RuntimeLifecycleView,
    });
    render(<RuntimeLifecyclePanel environment={stdio} />);

    expect(await screen.findByTestId('runtime-unenforced-containment')).toHaveTextContent(
      labels.unenforcedContainment
    );
  });

  it.each([
    ['a peer that enforces', true],
    ['a peer that has not connected to answer', undefined],
  ])('stays silent about containment for %s', async (_case, enforcesPathPolicy) => {
    const environment: Environment = { ...WSL, id: `quiet-${String(enforcesPathPolicy)}` };
    scenario.respondWithJson('GET', `/api/environments/${environment.id}/runtime`, {
      body: {
        ...VIEW,
        ...(enforcesPathPolicy === undefined ? {} : { enforcesPathPolicy }),
      } satisfies RuntimeLifecycleView,
    });
    render(<RuntimeLifecyclePanel environment={environment} />);

    await screen.findByTestId('runtime-lifecycle-panel');
    expect(screen.queryByTestId('runtime-unenforced-containment')).not.toBeInTheDocument();
  });

  // #800: the offer rendered on every card with a push action, so a healthy,
  // up-to-date machine read as though the matching runtime were still missing.
  // Version equality settles it on a rolling channel too: a canary build's
  // version carries its own commit, and only the asset filename is reused.
  describe('runtime offer', () => {
    const STAGED = {
      version: '9.9.9',
      platformId: 'linux-x64',
      assetName: 'mangostudio-runtime-9.9.9-linux-x64',
      path: '/home/test/.mango/runtime-cache/9.9.9/mangostudio-runtime-9.9.9-linux-x64',
      verify: 'sha256sum -c -',
      present: false,
    };

    function viewWith(
      installed: string | null,
      options: { runtimeVersion?: string } = {}
    ): RuntimeLifecycleView {
      if (installed === null) return { ...VIEW, stale: false, stagedRuntime: STAGED };
      return {
        ...VIEW,
        stale: false,
        stagedRuntime: STAGED,
        health: {
          schemaVersion: 1,
          slot: 'wsl',
          source: 'provisioned',
          runtimeVersion: options.runtimeVersion ?? installed,
          version: installed,
          binaryPath: '/home/test/.mango/runtime/wsl/current/mangostudio-runtime',
          digest: `sha256:${'a'.repeat(64)}`,
          platformId: 'linux-x64',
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
            externalAgents: true,
          },
          setup: { state: 'configured' },
          platform: 'linux',
          arch: 'x64',
          homeDir: '/home/test',
          shells: ['bash'],
          git: { available: true, version: '2.51.0' },
          lastError: null,
          audit: { enabled: false },
        },
      };
    }

    it('says so when the machine already runs the offered build', async () => {
      const environment: Environment = { ...WSL, id: 'offer-matching' };
      scenario.respondWithJson('GET', '/api/environments/offer-matching/runtime', {
        body: viewWith('9.9.9'),
      });
      render(<RuntimeLifecyclePanel environment={environment} />);

      expect(await screen.findByTestId('runtime-offer-matched')).toHaveTextContent(
        formatMessage(labels.staged.matched, { version: '9.9.9' })
      );
      expect(screen.queryByTestId('runtime-offer')).not.toBeInTheDocument();
      // The actions stay: a reinstall is still a thing to want.
      expect(screen.getByRole('button', { name: labels.actions.reinstall })).toBeInTheDocument();
    });

    it.each([
      ['a machine on a different build', '9.9.8', false, undefined],
      ['a machine that has never reported one', null, false, undefined],
      ['matching health that is stale', '9.9.9', true, undefined],
      ['a slot that was updated while this process still needs a restart', '9.9.9', false, '9.9.8'],
    ] as const)(
      'keeps offering the install for %s',
      async (_case, installed, stale, runtimeVersion) => {
        const environment: Environment = {
          ...WSL,
          id: `offer-${installed ?? 'none'}-${String(stale)}`,
        };
        scenario.respondWithJson('GET', `/api/environments/${environment.id}/runtime`, {
          body: { ...viewWith(installed, { runtimeVersion }), stale },
        });
        render(<RuntimeLifecyclePanel environment={environment} />);

        expect(await screen.findByTestId('runtime-offer')).toHaveTextContent(
          formatMessage(labels.staged.offer, { version: '9.9.9', platform: 'linux-x64' })
        );
        expect(screen.queryByTestId('runtime-offer-matched')).not.toBeInTheDocument();
      }
    );

    it('names how many methods the connected build implements', async () => {
      const environment: Environment = { ...WSL, id: 'discovered', status: { state: 'connected' } };
      const implemented = {
        schema: 1,
        fingerprint: `${'e'.repeat(12)}${'0'.repeat(52)}`,
        features: {
          git: true,
          probing: true,
          mcp: true,
          library: true,
          checkpoints: true,
          fsRead: true,
          fsWrite: true,
          shell: true,
          update: true,
          externalAgents: true,
          terminal: true,
        },
        methods: ['runtime.discover', 'runtime.health', 'shell.run'],
      };
      scenario.respondWithJson('GET', '/api/environments/discovered/runtime', {
        body: { ...viewWith('9.9.9'), implementation: implemented },
      });
      render(<RuntimeLifecyclePanel environment={environment} />);

      expect(
        await screen.findByText(
          formatMessage(labels.implementation, { count: '3', fingerprint: 'e'.repeat(12) }),
          { exact: false }
        )
      ).toBeInTheDocument();
    });
  });

  it('shows a refused consent inside the dialog that asked for it', async () => {
    scenario
      .respondWithJson('GET', '/api/environments/ubuntu-box/runtime', {
        body: { ...VIEW, actions: ['setup'] },
      })
      .respondWithJson('POST', '/api/environments/ubuntu-box/runtime/setup', {
        status: 502,
        body: { error: 'The machine did not answer.', code: 'UPSTREAM' },
      });
    const user = userEvent.setup();
    render(<RuntimeLifecyclePanel environment={WSL} />);

    await user.click(await screen.findByRole('button', { name: labels.actions.setup }));
    const dialog = await screen.findByTestId('runtime-consent-dialog');
    await user.click(
      within(dialog).getByRole('button', {
        name: formatMessage(labels.consent.confirm, { name: WSL.name }),
      })
    );

    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      'The machine did not answer.'
    );
  });

  // The hub refuses a second run while one is active, so a console that closed
  // on a failed cancel would hide an install that is still going.
  it.each([
    ['install', 'install'],
    ['upgrade', 'update'],
  ] as const)('keeps the console of an %s open when a cancel fails', async (action, kind) => {
    scenario
      .respondWithJson('GET', '/api/environments/ubuntu-box/runtime', {
        body: { ...VIEW, actions: [action] },
      })
      .respondWithJson('POST', '/api/environments/ubuntu-box/runtime/install', {
        body: { runId: 'run-1' },
      })
      .respondWithJson('POST', '/api/environments/ubuntu-box/runtime/runs/run-1/cancel', {
        status: 502,
        body: { error: 'The install could not be stopped.', code: 'UPSTREAM' },
      });
    // The log stream stays open: the run has not finished.
    const scenarioFetch = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      if (!url.endsWith('/runs/run-1/log')) return scenarioFetch(input, init);
      return Promise.resolve(
        new Response(new ReadableStream(), { headers: { 'Content-Type': 'text/event-stream' } })
      );
    }) as typeof fetch;
    const user = userEvent.setup();
    render(<RuntimeLifecyclePanel environment={WSL} />);

    await user.click(await screen.findByRole('button', { name: labels.actions[action] }));
    const cancel = await screen.findByRole('button', {
      name: en.environments.install.cancelRun[kind],
    });
    await user.click(cancel);

    expect(await screen.findByRole('alert')).toHaveTextContent('The install could not be stopped.');
    expect(cancel).toBeInTheDocument();
  });
});
