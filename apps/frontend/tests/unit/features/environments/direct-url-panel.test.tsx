/**
 * The Direct URL card where the address or the token is wrong: what is wrong is
 * said at the field or by name, not as a request that failed somewhere.
 */

import { beforeEach, describe, expect, it } from 'bun:test';

import type { Environment } from '@mangostudio/shared/environments';
import { en } from '@mangostudio/shared/i18n';
import userEvent from '@testing-library/user-event';

import { EnvironmentEntitiesOverview } from '../../../../src/features/environments/components/EnvironmentEntitiesOverview';
import { render, screen, waitFor, within } from '../../../support/harness/render';
import { installFetchScenario } from '../../../support/mocks/create-fetch-scenario';

const scenario = installFetchScenario();
const entities = en.environments.entities;
const labels = entities.directUrl;

const LAN_BOX: Environment = {
  id: 'lan-box',
  name: 'LAN box',
  transportKind: 'http',
  config: { baseUrl: 'http://192.168.1.10:8787' },
  enabled: true,
  allowInstalls: false,
  virtual: false,
  hasRuntimeToken: true,
  createdAt: 1,
  updatedAt: 1,
  status: { state: 'disconnected' },
};

beforeEach(() => {
  scenario
    .respondWithJson('GET', '/api/environments', { body: [LAN_BOX] })
    .respondWithJson('GET', '/api/environments/lan-box/runtime', {
      body: { health: null, readAt: null, stale: true, actions: [], slotBytes: null },
    })
    .respondWithJson('PUT', '/api/environments/lan-box', { body: LAN_BOX });
});

function savedUpdates(): number {
  return scenario.fetchMock.mock.calls.filter(([, init]) => init?.method?.toUpperCase() === 'PUT')
    .length;
}

describe('Direct URL card', () => {
  it('prints serve before the service, called from the folder of the download', async () => {
    scenario.respondWithJson('GET', '/api/environments/lan-box/runtime', {
      body: {
        health: null,
        readAt: null,
        stale: true,
        actions: [],
        slotBytes: null,
        manualCommands: [
          {
            platformId: 'linux-x64',
            download: 'curl …',
            install: './mangostudio-runtime install',
            setup: './mangostudio-runtime setup --slot remote --profile full --yes',
            serviceInstall: './mangostudio-runtime service install --mode serve',
          },
        ],
      },
    });
    render(<EnvironmentEntitiesOverview />);
    const panel = await screen.findByTestId('direct-url-panel');
    await within(panel).findByText(labels.serviceHint);

    expect([...panel.querySelectorAll('code')].map((command) => command.textContent)).toEqual([
      './mangostudio-runtime serve --listen 192.168.1.10:8787',
      './mangostudio-runtime service install --mode serve',
    ]);
  });

  it.each([
    ['https://runtime.example.com', '127.0.0.1:8787'],
    ['https://runtime.example.com:8443', '127.0.0.1:8787'],
    // The proxy already has the port the card would print.
    ['https://runtime.example.com:8787', '127.0.0.1:8788'],
  ])('prints a loopback port for the proxy in front of %s', async (baseUrl, listen) => {
    scenario.respondWithJson('GET', '/api/environments', {
      body: [{ ...LAN_BOX, config: { baseUrl } }],
    });
    render(<EnvironmentEntitiesOverview />);
    const panel = await screen.findByTestId('direct-url-panel');

    expect(panel.querySelector('code')).toHaveTextContent(
      new RegExp(`serve --listen ${RegExp.escape(listen)}$`)
    );
    expect(within(panel).getByText(labels.serveBehindProxy)).toBeInTheDocument();
  });

  it('does not ask for a proxy in front of an http address', async () => {
    render(<EnvironmentEntitiesOverview />);
    const panel = await screen.findByTestId('direct-url-panel');

    expect(panel.querySelector('code')).toHaveTextContent(/serve --listen 192\.168\.1\.10:8787$/);
    expect(within(panel).queryByText(labels.serveBehindProxy)).toBeNull();
  });

  it('asks for the scheme at the address field instead of sending the address', async () => {
    const user = userEvent.setup();
    render(<EnvironmentEntitiesOverview />);
    const panel = await screen.findByTestId('direct-url-panel');
    const address = within(panel).getByLabelText(labels.baseUrlLabel);

    await user.clear(address);
    await user.type(address, '192.168.1.11:8787');
    expect(address).toBeValid();
    await user.tab();

    expect(address).toBeInvalid();
    expect(address).toHaveAccessibleDescription(labels.schemeMissing);
    expect(within(panel).getByRole('button', { name: labels.tokenSave })).toBeDisabled();
    expect(savedUpdates()).toBe(0);

    await user.clear(address);
    await user.type(address, 'http://192.168.1.11:8787');
    expect(address).toBeValid();
    await user.click(within(panel).getByRole('button', { name: labels.tokenSave }));
    await waitFor(() => expect(savedUpdates()).toBe(1));
  });

  it('says the runtime refused the token when that is why it did not connect', async () => {
    scenario.respondWithJson('POST', '/api/environments/lan-box/connect', {
      status: 503,
      body: {
        error: 'The hub text, always in English.',
        code: 'ENVIRONMENT_UNAVAILABLE',
        details: { reason: 'credential-refused' },
      },
    });
    render(<EnvironmentEntitiesOverview />);

    await userEvent.click(await screen.findByRole('button', { name: entities.connect }));

    expect(await screen.findByRole('alert')).toHaveTextContent(labels.tokenRefused);
  });
});
