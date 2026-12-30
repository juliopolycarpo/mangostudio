/**
 * A pairing token is readable exactly once, which makes what this panel shows —
 * and when it stops showing it — part of the security story rather than a
 * presentation detail.
 */

import { beforeEach, describe, expect, it } from 'bun:test';

import type { Environment, RuntimeManualCommands } from '@mangostudio/shared/environments';
import { en } from '@mangostudio/shared/i18n';
import userEvent from '@testing-library/user-event';

import { EnvironmentEntitiesOverview } from '../../../../src/features/environments/components/EnvironmentEntitiesOverview';
import { localEnvironment } from '../../../support/fixtures/local-environment';
import { render, screen, waitFor, within } from '../../../support/harness/render';
import { installFetchScenario } from '../../../support/mocks/create-fetch-scenario';

const scenario = installFetchScenario();
const labels = en.environments.entities.pairing;
const addLabels = en.environments.entities.add;

const TOKEN = 'mrt_selector.thesecrethalf';
const ENDPOINT = 'wss://hub.example.com/api/runtime';

const LOCAL = localEnvironment();

const PAIRED: Environment = {
  id: 'workshop',
  name: 'Workshop',
  transportKind: 'websocket',
  config: {},
  enabled: true,
  allowInstalls: false,
  virtual: false,
  createdAt: 1,
  updatedAt: 1,
  status: { state: 'disconnected' },
};

function manualCommands(platformId: 'linux-x64' | 'windows-x64'): RuntimeManualCommands {
  const runtime =
    platformId === 'windows-x64' ? '.\\mangostudio-runtime.exe' : './mangostudio-runtime';
  return {
    platformId,
    download: 'curl …',
    install: `${runtime} install`,
    setup: `${runtime} setup --slot remote --profile full --yes`,
    serviceInstall: `${runtime} service install --mode connect`,
  };
}

/** Every command the pairing panel prints, top to bottom. */
async function printedCommands(): Promise<(string | null)[]> {
  return [...(await panel()).querySelectorAll('code')].map((command) => command.textContent);
}

function panel(): Promise<HTMLElement> {
  return screen.findByTestId('runtime-pairing-panel');
}

beforeEach(() => {
  scenario
    .respondWithJson('GET', '/api/environments', { body: [LOCAL, PAIRED] })
    .respondWithJson('GET', '/api/environments/wsl', {
      body: { available: false, distributions: [], reason: 'not-windows' },
    })
    .respondWithJson('GET', '/api/environments/workshop/runtime', {
      body: {
        health: null,
        readAt: null,
        stale: true,
        slotBytes: null,
        actions: [],
        manualCommands: [manualCommands('linux-x64'), manualCommands('windows-x64')],
      },
    })
    .respondWithJson('GET', '/api/environments/workshop/pairing', {
      body: { endpoint: ENDPOINT, token: null },
    })
    .respondWithJson('POST', '/api/environments/workshop/pairing', {
      body: { environmentId: 'workshop', createdAt: 1, lastSeenAt: null, token: TOKEN },
      status: 201,
    });
});

describe('RuntimePairingPanel', () => {
  it('shows the panel only for environments the runtime dials into', async () => {
    render(<EnvironmentEntitiesOverview />);
    await screen.findByTestId('runtime-pairing-panel');

    // Local is in-process; nothing dials in, so there is no credential to hold.
    expect(screen.getAllByTestId('runtime-pairing-panel')).toHaveLength(1);
  });

  it('reports that no token exists yet', async () => {
    render(<EnvironmentEntitiesOverview />);

    expect(within(await panel()).getByText(labels.noToken)).toBeInTheDocument();
  });

  it('prints the connect command with the token piped in, never as an argument', async () => {
    const user = userEvent.setup();
    render(<EnvironmentEntitiesOverview />);
    await user.click(within(await panel()).getByRole('button', { name: labels.issue }));

    const [posix, powershell] = await within(await panel()).findAllByText(
      /mangostudio-runtime(\.exe)? connect/
    );
    // By path: the download is in the current folder, and no shell looks there.
    expect(posix?.textContent).toContain(`printf %s '${TOKEN}' | ./mangostudio-runtime connect`);
    expect(posix?.textContent).toContain(`--hub ${ENDPOINT}`);
    expect(posix?.textContent).toContain('--token -');
    // `printf` and single quotes are neither `cmd.exe` nor PowerShell, so a
    // Windows operator following the POSIX line gets a parse error rather than
    // a paired machine. The environment variable is the documented second way
    // in, and it keeps the secret out of argv the same way.
    expect(powershell?.textContent).toContain(
      `$env:MANGOSTUDIO_RUNTIME_TOKEN='${TOKEN}'; .\\mangostudio-runtime.exe connect`
    );
    expect(powershell?.textContent).toContain(`--hub ${ENDPOINT}`);
    // `--token <secret>` would put the credential in a command line every
    // process on that machine can read.
    for (const line of [posix, powershell]) {
      expect(line?.textContent).not.toContain(`--token ${TOKEN}`);
    }
  });

  // The runtime was downloaded to the current folder, which no shell searches,
  // and the service refuses until `connect` has stored the address and token.
  it('prints commands that run in order from the folder of the download', async () => {
    const user = userEvent.setup();
    render(<EnvironmentEntitiesOverview />);
    await user.click(within(await panel()).getByRole('button', { name: labels.issue }));
    await within(await panel()).findByText(labels.serviceHint);

    expect(await printedCommands()).toEqual([
      `printf %s '${TOKEN}' | ./mangostudio-runtime connect --hub ${ENDPOINT} --token -`,
      `$env:MANGOSTUDIO_RUNTIME_TOKEN='${TOKEN}'; .\\mangostudio-runtime.exe connect --hub ${ENDPOINT}`,
      './mangostudio-runtime service install --mode connect',
      '.\\mangostudio-runtime.exe service install --mode connect',
    ]);
  });

  it('prints only the PowerShell commands for a machine that reported Windows', async () => {
    scenario.respondWithJson('GET', '/api/environments/workshop/runtime', {
      body: {
        health: null,
        readAt: null,
        stale: true,
        slotBytes: null,
        actions: [],
        manualCommands: [manualCommands('windows-x64')],
      },
    });
    const user = userEvent.setup();
    render(<EnvironmentEntitiesOverview />);
    await user.click(within(await panel()).getByRole('button', { name: labels.issue }));
    await within(await panel()).findByText(labels.serviceHint);

    expect(await printedCommands()).toEqual([
      `$env:MANGOSTUDIO_RUNTIME_TOKEN='${TOKEN}'; .\\mangostudio-runtime.exe connect --hub ${ENDPOINT}`,
      '.\\mangostudio-runtime.exe service install --mode connect',
    ]);
  });

  it('warns when the hub has not been told its own public address', async () => {
    scenario.respondWithJson('GET', '/api/environments/workshop/pairing', {
      body: { endpoint: null, token: null },
    });
    const user = userEvent.setup();
    render(<EnvironmentEntitiesOverview />);

    expect(within(await panel()).getByText(labels.endpointUnset)).toBeInTheDocument();

    await user.click(within(await panel()).getByRole('button', { name: labels.issue }));
    const commands = await within(await panel()).findAllByText(
      /mangostudio-runtime(\.exe)? connect/
    );
    // A placeholder, not a guess: the request's own Host header is spoofable.
    for (const command of commands) {
      // With the scheme already there, since runtimes of older releases refuse `http://`.
      expect(command.textContent).toContain(`--hub ws://${labels.endpointPlaceholder}/api/runtime`);
    }
  });

  it('offers no Connect or Disconnect, which a runtime that dials in would undo', async () => {
    scenario
      .respondWithJson('GET', '/api/environments', {
        body: [{ ...PAIRED, status: { state: 'connected' } }],
      })
      .respondWithJson('GET', '/api/environments/workshop/pairing', {
        body: {
          endpoint: ENDPOINT,
          token: { environmentId: 'workshop', createdAt: 1, lastSeenAt: null },
        },
      });
    render(<EnvironmentEntitiesOverview />);

    const card = await screen.findByTestId('environment-entity-card');
    // Revoking the token is the control that does end the connection.
    expect(await within(card).findByRole('button', { name: labels.revoke })).toBeEnabled();
    const { connect, disconnect } = en.environments.entities;
    for (const name of [connect, disconnect]) {
      expect(within(card).queryByRole('button', { name }), `button "${name}"`).toBeNull();
    }
  });

  it('offers rotation and revocation once a token exists', async () => {
    scenario.respondWithJson('GET', '/api/environments/workshop/pairing', {
      body: {
        endpoint: ENDPOINT,
        token: { environmentId: 'workshop', createdAt: 1, lastSeenAt: null },
      },
    });
    render(<EnvironmentEntitiesOverview />);

    const section = await panel();
    await waitFor(() =>
      expect(within(section).getByRole('button', { name: labels.rotate })).toBeInTheDocument()
    );
    expect(within(section).getByRole('button', { name: labels.revoke })).toBeInTheDocument();
    expect(within(section).getByText(labels.neverSeen)).toBeInTheDocument();
  });
});

describe('Add Environment reachability picker', () => {
  it('creates a paired environment with no hub-side configuration', async () => {
    scenario.respondWithJson('POST', '/api/environments', { body: PAIRED, status: 201 });
    const user = userEvent.setup();
    render(<EnvironmentEntitiesOverview />);
    await screen.findByTestId('runtime-pairing-panel');
    await user.click(screen.getByRole('button', { name: addLabels.trigger }));

    const dialog = await screen.findByTestId('add-environment-dialog');
    await user.click(within(dialog).getByRole('radio', { name: addLabels.reachPaired }));
    await user.type(within(dialog).getByRole('textbox', { name: addLabels.nameLabel }), 'Workshop');
    await user.click(within(dialog).getByRole('button', { name: addLabels.submit }));

    await waitFor(() => expect(screen.queryByTestId('add-environment-dialog')).toBeNull());
    const call = scenario.fetchMock.mock.calls.find(
      ([input, init]) =>
        (init as RequestInit | undefined)?.method?.toUpperCase() === 'POST' &&
        String(input instanceof Request ? input.url : input).endsWith('/api/environments')
    );
    // eslint-disable-next-line @typescript-eslint/no-base-to-string -- The fixture expects the request body to contain serialized JSON.
    expect(JSON.parse(String((call?.[1] as RequestInit | undefined)?.body))).toEqual({
      id: 'workshop',
      name: 'Workshop',
      transportKind: 'websocket',
      config: {},
    });
  });
});
