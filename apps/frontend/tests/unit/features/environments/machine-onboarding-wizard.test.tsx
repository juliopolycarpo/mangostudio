/**
 * The guided flow, from the picker to the step that can refuse to continue.
 *
 * Two things here are worth more than the rest. The paired branch must not
 * advance past the end-state step when MangoStudio does not know its own public
 * address — provisioning a machine that has nowhere to dial is the failure this
 * flow exists to prevent. And the install permission must arrive unticked: it
 * is one half of a two-sided agreement, and a pre-ticked box is a decision
 * taken on somebody's behalf.
 */

import { beforeEach, describe, expect, it } from 'bun:test';

import type { Environment } from '@mangostudio/shared/environments';
import { en } from '@mangostudio/shared/i18n';
import userEvent from '@testing-library/user-event';

import { EnvironmentEntitiesOverview } from '../../../../src/features/environments/components/EnvironmentEntitiesOverview';
import { localEnvironment } from '../../../support/fixtures/local-environment';
import { render, screen, waitFor, within } from '../../../support/harness/render';
import { installFetchScenario } from '../../../support/mocks/create-fetch-scenario';

const scenario = installFetchScenario();
const add = en.environments.entities.add;
const labels = en.environments.onboarding;
const USER_FIELD = new RegExp(`^${add.sshUserLabel}`);
const PAIRABLE = { endpoint: 'https://hub.example.test/api/runtime', token: null };

const NO_WSL = { available: false, distributions: [], reason: 'not-windows' as const };
const NO_CONTAINERS = { available: false, engines: [] };

const LOCAL = localEnvironment();

const PAIRED: Environment = {
  id: 'vps',
  name: 'vps.example.test',
  transportKind: 'websocket',
  config: {},
  enabled: true,
  allowInstalls: false,
  virtual: false,
  createdAt: 1,
  updatedAt: 1,
  status: { state: 'disconnected' },
};

const SSH: Environment = {
  ...PAIRED,
  transportKind: 'ssh',
  config: { host: 'vps.example.test', user: 'wrong' },
};

function requestsTo(method: 'POST' | 'PUT', path: string): Record<string, unknown>[] {
  return scenario.fetchMock.mock.calls
    .filter(([input, init]) => {
      const url = input instanceof Request ? input.url : String(input);
      return init?.method?.toUpperCase() === method && url.endsWith(path);
    })
    .map(([, init]) => {
      // eslint-disable-next-line @typescript-eslint/no-base-to-string -- The fixture expects the request body to contain serialized JSON.
      return JSON.parse(String(init?.body)) as Record<string, unknown>;
    });
}

/** Opens the picker and takes the guided answer out of it. */
async function openWizard(): Promise<HTMLElement> {
  const user = userEvent.setup();
  render(<EnvironmentEntitiesOverview />);
  await screen.findByTestId('environment-entity-card');
  await user.click(screen.getByRole('button', { name: en.environments.entities.add.trigger }));
  const dialog = await screen.findByTestId('add-environment-dialog');
  await user.click(within(dialog).getByTestId('add-environment-onboarding'));
  return await screen.findByTestId('machine-onboarding-wizard');
}

/** Types the address and the user, picks the end state, and creates the environment. */
async function createThroughWizard(created: Environment, sshUser: string): Promise<void> {
  scenario
    .respondWithJson('POST', '/api/environments', { body: created, status: 201 })
    .respondWithJson('GET', '/api/environments/vps/runtime', {
      body: { health: null, readAt: null, stale: true, slotBytes: null, actions: [] },
    });
  const user = userEvent.setup();
  const wizard = await openWizard();
  await user.type(
    within(wizard).getByRole('textbox', { name: add.sshHostLabel }),
    'vps.example.test'
  );
  await user.type(within(wizard).getByRole('textbox', { name: USER_FIELD }), sshUser);
  await user.click(within(wizard).getByRole('button', { name: labels.continue }));
  if (created.transportKind === 'websocket') {
    await user.click(await screen.findByRole('radio', { name: labels.endStatePaired }));
  }
  scenario.respondWithJson('GET', '/api/environments', { body: [LOCAL, created] });
  await user.click(screen.getByRole('button', { name: labels.continue }));
}

/** Goes back from the step that reaches the machine and types another user. */
async function correctUser(sshUser: string): Promise<void> {
  const user = userEvent.setup();
  await user.click(await screen.findByRole('button', { name: labels.changeConnection }));
  const field = within(await screen.findByTestId('onboarding-reach-step')).getByRole('textbox', {
    name: USER_FIELD,
  });
  await user.clear(field);
  await user.type(field, sshUser);
  await user.click(screen.getByRole('button', { name: labels.continue }));
  await screen.findByTestId('onboarding-end-state-step');
  await user.click(screen.getByRole('button', { name: labels.continue }));
}

beforeEach(() => {
  scenario
    .respondWithJson('GET', '/api/environments', { body: [LOCAL] })
    .respondWithJson('GET', '/api/environments/wsl', { body: NO_WSL })
    .respondWithJson('GET', '/api/environments/containers', { body: NO_CONTAINERS });
});

describe('MachineOnboardingWizard', () => {
  it('opens from the reachability picker and starts on the ssh form', async () => {
    const wizard = await openWizard();

    expect(within(wizard).getByTestId('onboarding-reach-step')).toBeInTheDocument();
    // The add form is gone rather than stacked behind it: the guided answer
    // asks the same questions in its own order.
    expect(screen.queryByTestId('add-environment-dialog')).toBeNull();
  });

  it('says Windows is out of scope before anything is pushed', async () => {
    const wizard = await openWizard();

    expect(within(wizard).getByText(labels.reachWindows)).toBeInTheDocument();
  });

  it('will not continue past a host it could never reach', async () => {
    const user = userEvent.setup();
    const wizard = await openWizard();

    const advance = within(wizard).getByRole('button', { name: labels.continue });
    expect(advance).toBeDisabled();

    // A leading dash would arrive at ssh as an option, not a destination.
    await user.type(within(wizard).getByRole('textbox', { name: add.sshHostLabel }), '-oProxy=x');
    expect(within(wizard).getByRole('button', { name: labels.continue })).toBeDisabled();
  });

  it('creates an ssh environment from the host that was typed', async () => {
    scenario.respondWithJson('POST', '/api/environments', {
      body: { ...PAIRED, id: 'vps', transportKind: 'ssh', config: { host: 'vps.example.test' } },
      status: 201,
    });
    const user = userEvent.setup();
    const wizard = await openWizard();

    await user.type(
      within(wizard).getByRole('textbox', { name: add.sshHostLabel }),
      'vps.example.test'
    );
    await user.click(within(wizard).getByRole('button', { name: labels.continue }));

    const endState = await screen.findByTestId('onboarding-end-state-step');
    // The name defaults to the host, so the common case needs no second answer.
    expect(within(endState).getByRole('textbox', { name: add.nameLabel })).toHaveValue(
      'vps.example.test'
    );
    await user.click(within(endState).getByRole('button', { name: labels.continue }));

    await waitFor(() =>
      expect(requestsTo('POST', '/api/environments')).toEqual([
        {
          id: 'vps-example-test',
          name: 'vps.example.test',
          transportKind: 'ssh',
          config: { host: 'vps.example.test' },
        },
      ])
    );
  });

  it('refuses the paired end state while the hub has no public address', async () => {
    scenario
      .respondWithJson('POST', '/api/environments', { body: PAIRED, status: 201 })
      // The hub answers with no dial address: `server.publicUrl` is unset.
      .respondWithJson('GET', '/api/environments/vps/pairing', {
        body: { endpoint: null, token: null },
      })
      .respondWithJson('GET', '/api/environments/vps/runtime', {
        body: { health: null, readAt: null, stale: true, slotBytes: null, actions: [] },
      });
    const user = userEvent.setup();
    const wizard = await openWizard();

    await user.type(
      within(wizard).getByRole('textbox', { name: add.sshHostLabel }),
      'vps.example.test'
    );
    await user.click(within(wizard).getByRole('button', { name: labels.continue }));

    const endState = await screen.findByTestId('onboarding-end-state-step');
    await user.click(within(endState).getByRole('radio', { name: labels.endStatePaired }));
    // The row the POST creates is what the gate can ask about, so the list has
    // to carry it from the refetch the mutation triggers.
    scenario.respondWithJson('GET', '/api/environments', { body: [LOCAL, PAIRED] });
    await user.click(within(endState).getByRole('button', { name: labels.continue }));

    // The row exists — it is the flow's anchor — but the machine has not been
    // touched, and the gate names the setting rather than the step that failed.
    const gate = await screen.findByTestId('onboarding-public-url-gate');
    expect(gate).toHaveTextContent(en.environments.entities.pairing.endpointUnset);
    expect(screen.getByTestId('onboarding-end-state-step')).toBeInTheDocument();
    expect(screen.queryByTestId('onboarding-provision-step')).toBeNull();
  });

  it('says so and offers another go when the gate itself cannot be asked', async () => {
    scenario
      .respondWithJson('POST', '/api/environments', { body: PAIRED, status: 201 })
      // Not "no address" — no answer at all. The gate has to hold, and holding
      // silently behind a disabled button is the failure this covers.
      .respondWithJson('GET', '/api/environments/vps/pairing', {
        body: { code: 'internal_error', message: 'nope' },
        status: 500,
      })
      .respondWithJson('GET', '/api/environments/vps/runtime', {
        body: { health: null, readAt: null, stale: true, slotBytes: null, actions: [] },
      });
    const user = userEvent.setup();
    const wizard = await openWizard();

    await user.type(
      within(wizard).getByRole('textbox', { name: add.sshHostLabel }),
      'vps.example.test'
    );
    await user.click(within(wizard).getByRole('button', { name: labels.continue }));

    const endState = await screen.findByTestId('onboarding-end-state-step');
    await user.click(within(endState).getByRole('radio', { name: labels.endStatePaired }));
    scenario.respondWithJson('GET', '/api/environments', { body: [LOCAL, PAIRED] });
    await user.click(within(endState).getByRole('button', { name: labels.continue }));

    expect(await screen.findByRole('alert')).toHaveTextContent(labels.endStatePairingUnavailable);
    expect(screen.getByTestId('onboarding-end-state-step')).toBeInTheDocument();

    // Continue asks again: once the hub answers, the flow moves on without
    // making anyone reopen the wizard, and without a second row.
    scenario.respondWithJson('GET', '/api/environments/vps/pairing', { body: PAIRABLE });
    await user.click(screen.getByRole('button', { name: labels.continue }));
    expect(await screen.findByTestId('onboarding-permissions-step')).toBeInTheDocument();
    expect(requestsTo('POST', '/api/environments')).toHaveLength(1);
  });

  it('moves on by itself once the paired environment exists', async () => {
    scenario.respondWithJson('GET', '/api/environments/vps/pairing', { body: PAIRABLE });
    await createThroughWizard(PAIRED, 'deploy');

    expect(await screen.findByTestId('onboarding-permissions-step')).toBeInTheDocument();
  });

  it('corrects the ssh details of the environment it already created', async () => {
    scenario.respondWithJson('PUT', '/api/environments/vps', { body: SSH });
    await createThroughWizard(SSH, 'wrong');
    await correctUser('deploy');

    expect(await screen.findByTestId('onboarding-provision-step')).toBeInTheDocument();
    expect(requestsTo('PUT', '/api/environments/vps')).toEqual([
      { config: { host: 'vps.example.test', user: 'deploy' } },
    ]);
    expect(requestsTo('POST', '/api/environments')).toHaveLength(1);
  });

  // The name defaults to the host, so a typo in the host is in both.
  it('corrects the name of the environment along with the host', async () => {
    scenario.respondWithJson('PUT', '/api/environments/vps', { body: SSH });
    await createThroughWizard(SSH, 'deploy');
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: labels.changeConnection }));
    await user.click(await screen.findByRole('button', { name: labels.continue }));
    const name = await screen.findByRole('textbox', { name: add.nameLabel });
    expect(name).toHaveValue(SSH.name);
    await user.clear(name);
    await user.type(name, 'Build box');
    await user.click(screen.getByRole('button', { name: labels.continue }));

    expect(await screen.findByTestId('onboarding-provision-step')).toBeInTheDocument();
    expect(requestsTo('PUT', '/api/environments/vps')).toMatchObject([{ name: 'Build box' }]);
  });

  it('stays on the step when the corrected details cannot be saved', async () => {
    scenario.respondWithJson('PUT', '/api/environments/vps', {
      status: 409,
      body: { error: 'The environment is busy.', code: 'CONFLICT' },
    });
    await createThroughWizard(SSH, 'wrong');
    await correctUser('deploy');

    expect(await screen.findByRole('alert')).toHaveTextContent('The environment is busy.');
    expect(screen.getByTestId('onboarding-end-state-step')).toBeInTheDocument();
  });

  it('provisions a paired machine with the corrected ssh details', async () => {
    scenario
      .respondWithJson('GET', '/api/environments/vps/pairing', { body: PAIRABLE })
      .respondWithJson('POST', '/api/environments/vps/runtime/bootstrap', {
        status: 502,
        body: { error: 'The machine did not answer.', code: 'UPSTREAM' },
      });
    const user = userEvent.setup();
    await createThroughWizard(PAIRED, 'wrong');
    await user.click(await screen.findByTestId('onboarding-open-consent'));
    await user.click(
      within(await screen.findByTestId('runtime-consent-dialog')).getByRole('button', {
        name: /vps\.example\.test/,
      })
    );
    await user.click(await screen.findByRole('button', { name: labels.continue }));
    await correctUser('deploy');

    // The permissions chosen before the correction are still the answer.
    await screen.findByTestId('onboarding-permissions-step');
    await user.click(screen.getByRole('button', { name: labels.continue }));
    await user.click(await screen.findByTestId('onboarding-provision-start'));
    await screen.findByRole('alert');
    expect(requestsTo('POST', '/api/environments/vps/runtime/bootstrap')).toMatchObject([
      { ssh: { host: 'vps.example.test', user: 'deploy' } },
    ]);
  });

  it('does not offer to change the ssh details while the install runs', async () => {
    scenario.respondWithJson('POST', '/api/environments/vps/runtime/install', {
      body: { runId: 'run-1' },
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
    await createThroughWizard(SSH, 'deploy');

    expect(await screen.findByRole('button', { name: labels.changeConnection })).toBeEnabled();
    await userEvent.setup().click(screen.getByTestId('onboarding-provision-start'));
    await screen.findByTestId('install-console');
    expect(screen.getByRole('button', { name: labels.changeConnection })).toBeDisabled();
  });
});
