/** Where the keyboard is while the name of an environment is edited, and after. */

import { beforeEach, describe, expect, it } from 'bun:test';

import type { Environment } from '@mangostudio/shared/environments';
import { en } from '@mangostudio/shared/i18n';
import userEvent from '@testing-library/user-event';

import { EnvironmentEntitiesOverview } from '../../../../src/features/environments/components/EnvironmentEntitiesOverview';
import { render, screen, waitFor } from '../../../support/harness/render';
import { installFetchScenario } from '../../../support/mocks/create-fetch-scenario';

const scenario = installFetchScenario();
const labels = en.environments.entities;

const DEVBOX: Environment = {
  id: 'devbox',
  name: 'Devbox',
  transportKind: 'stdio',
  config: {},
  enabled: true,
  allowInstalls: false,
  virtual: false,
  createdAt: 1,
  updatedAt: 1,
  status: { state: 'disconnected' },
};

beforeEach(() => {
  scenario
    .respondWithJson('GET', '/api/environments', { body: [DEVBOX] })
    .respondWithJson('PUT', '/api/environments/devbox', { body: { ...DEVBOX, name: 'Devbox 2' } });
});

const editButton = () => screen.findByRole('button', { name: labels.edit });

describe('editing an environment name', () => {
  it('puts the caret in the name field', async () => {
    render(<EnvironmentEntitiesOverview />);
    await userEvent.click(await editButton());

    expect(screen.getByLabelText(labels.nameLabel)).toHaveFocus();
  });

  it.each([
    ['Escape', '{Escape}'],
    ['Enter on an unchanged name', '{Enter}'],
    ['Enter on a new name', ' 2{Enter}'],
  ])('gives the focus back to the button after %s', async (_ending, keys) => {
    render(<EnvironmentEntitiesOverview />);
    await userEvent.click(await editButton());
    await userEvent.keyboard(keys);

    await waitFor(async () => expect(await editButton()).toHaveFocus());
  });

  it.each([labels.save, labels.cancel])('gives the focus back after "%s"', async (ending) => {
    render(<EnvironmentEntitiesOverview />);
    await userEvent.click(await editButton());
    await userEvent.keyboard(' 2');
    await userEvent.click(screen.getByRole('button', { name: ending }));

    await waitFor(async () => expect(await editButton()).toHaveFocus());
  });
});
