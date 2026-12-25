/**
 * The removal dialog says how much the runtime on that machine takes up, in the
 * same units as every other size in the app.
 */

import { describe, expect, it } from 'bun:test';

import type { Environment, RuntimeRemoval } from '@mangostudio/shared/environments';
import { en } from '@mangostudio/shared/i18n';
import userEvent from '@testing-library/user-event';

import { EnvironmentEntitiesOverview } from '../../../../src/features/environments/components/EnvironmentEntitiesOverview';
import { formatMessage } from '../../../../src/lib/i18n-format';
import { render, screen, waitFor, within } from '../../../support/harness/render';
import { installFetchScenario } from '../../../support/mocks/create-fetch-scenario';

const scenario = installFetchScenario();
const labels = en.environments.entities;

const SSH_MACHINE: Environment = {
  id: 'build-01',
  name: 'Build 01',
  transportKind: 'ssh',
  config: { host: 'build-01.internal', user: 'deploy' },
  enabled: true,
  allowInstalls: false,
  virtual: false,
  createdAt: 1,
  updatedAt: 1,
  status: { state: 'disconnected' },
};

/** Named fake hub: one SSH machine whose runtime slot takes up `slotBytes`. */
function installHubReportingSlotBytes(
  slotBytes: number | null,
  runtimeRemoval: RuntimeRemoval = { allowed: true }
): void {
  const runtime = { health: null, readAt: null, stale: true, actions: [], runtimeRemoval };
  scenario
    .respondWithJson('GET', '/api/environments', { body: [SSH_MACHINE] })
    .respondWithJson('GET', '/api/environments/wsl', {
      body: { available: false, distributions: [], reason: 'not-windows' },
    })
    .respondWithJson('GET', '/api/environments/build-01/runtime', {
      body: { ...runtime, slotBytes: null },
    })
    .respondWithJson('GET', '/api/environments/build-01/runtime?slotBytes=true', {
      body: { ...runtime, slotBytes },
    });
}

describe('environment removal dialog', () => {
  it.each([
    [512, '512 B'],
    [1536, '1.5 KiB'],
    [3 * 1024 * 1024, '3 MiB'],
    [0, '—'],
    [null, '—'],
  ])('shows a runtime slot of %p bytes as %s', async (slotBytes, size) => {
    installHubReportingSlotBytes(slotBytes);
    const user = userEvent.setup();
    render(<EnvironmentEntitiesOverview />);

    const card = await screen.findByTestId('environment-entity-card');
    await user.click(within(card).getByRole('button', { name: labels.remove }));

    expect(
      await screen.findByText(formatMessage(labels.removeRuntimeBytes, { bytes: size }))
    ).toBeInTheDocument();
  });

  it.each<[string, RuntimeRemoval, string]>([
    [
      'the environments that share the machine',
      {
        allowed: false,
        reason: 'shared',
        environments: ['Build 02', 'Nightly'],
        otherAccounts: true,
      },
      formatMessage(labels.runtimeKeptShared, {
        environments: `Build 02, Nightly, ${labels.runtimeKeptOtherAccounts}`,
      }),
    ],
    [
      'the runtime path of its own',
      { allowed: false, reason: 'custom-path', runtimePath: '/opt/runtime' },
      formatMessage(labels.runtimeKeptCustomPath, { path: '/opt/runtime' }),
    ],
  ])('names %s instead of offering to delete the runtime', async (_what, removal, note) => {
    installHubReportingSlotBytes(512, removal);
    const user = userEvent.setup();
    render(<EnvironmentEntitiesOverview />);

    const card = await screen.findByTestId('environment-entity-card');
    await user.click(within(card).getByRole('button', { name: labels.remove }));
    const dialog = await screen.findByRole('dialog');

    expect(await within(dialog).findByText(note)).toBeInTheDocument();
    expect(within(dialog).queryByRole('checkbox')).not.toBeInTheDocument();
  });

  it('keeps the dialog open when another environment took the runtime meanwhile', async () => {
    installHubReportingSlotBytes(512);
    scenario.respondWithJson('DELETE', '/api/environments/build-01?removeRuntime=true', {
      status: 409,
      body: {
        error: 'untranslated',
        code: 'CONFLICT',
        details: { reason: 'runtime-not-removable' },
      },
    });
    const user = userEvent.setup();
    render(<EnvironmentEntitiesOverview />);
    const card = await screen.findByTestId('environment-entity-card');
    await user.click(within(card).getByRole('button', { name: labels.remove }));
    const dialog = await screen.findByRole('dialog');
    await user.click(await within(dialog).findByRole('checkbox'));
    expect(within(dialog).getByRole('checkbox')).toBeChecked();
    await user.click(within(dialog).getByRole('button', { name: labels.remove }));

    expect(await within(dialog).findByText(labels.runtimeNoLongerRemovable)).toBeInTheDocument();
    expect(within(dialog).getByRole('checkbox')).not.toBeChecked();
  });

  it('asks the hub to delete the runtime when the box is ticked', async () => {
    installHubReportingSlotBytes(512);
    scenario.respondWithJson('DELETE', '/api/environments/build-01?removeRuntime=true', {
      body: { success: true },
    });
    const user = userEvent.setup();
    render(<EnvironmentEntitiesOverview />);
    const card = await screen.findByTestId('environment-entity-card');
    await user.click(within(card).getByRole('button', { name: labels.remove }));
    const dialog = await screen.findByRole('dialog');
    await user.click(await within(dialog).findByRole('checkbox'));
    await user.click(within(dialog).getByRole('button', { name: labels.remove }));

    await waitFor(() => expect(card).not.toBeInTheDocument());
  });

  it.each([
    ['may still be', { place: 'file' }, 'file'],
    ['would be, if there was one', { place: 'keychain', unconfirmed: true }, 'unconfirmed'],
  ] as const)('says where the token of a removed environment %s', async (_what, left, message) => {
    const box: Environment = {
      ...SSH_MACHINE,
      transportKind: 'http',
      config: { baseUrl: 'https://box.example.test' },
    };
    scenario
      .respondWithJson('GET', '/api/environments', { body: [box] })
      .respondWithJson('GET', '/api/environments/wsl', {
        body: { available: false, distributions: [], reason: 'not-windows' },
      })
      .respondWithJson('DELETE', '/api/environments/build-01', {
        body: {
          success: true,
          secretsLeft: { ...left, entries: ['runtime-token:u1:build-01'] },
        },
      });
    const user = userEvent.setup();
    render(<EnvironmentEntitiesOverview />);
    const card = await screen.findByTestId('environment-entity-card');
    await user.click(within(card).getByRole('button', { name: labels.remove }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: labels.remove }));

    expect(
      await screen.findByText(
        formatMessage(labels.tokenLeft[message], { entries: 'runtime-token:u1:build-01' })
      )
    ).toBeInTheDocument();
    expect(screen.queryByTestId('environment-entity-card')).not.toBeInTheDocument();
  });
});
