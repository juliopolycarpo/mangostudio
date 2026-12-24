/**
 * The config form of an environment card while its save is in flight: what was
 * saved stops being a draft, and what was typed after pressing Save stays one.
 */

import { describe, expect, it } from 'bun:test';

import type { Environment } from '@mangostudio/shared/environments';
import { en } from '@mangostudio/shared/i18n';
import { act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { EnvironmentEntitiesOverview } from '../../../../src/features/environments/components/EnvironmentEntitiesOverview';
import { flushAsyncRender, render, screen, waitFor, within } from '../../../support/harness/render';
import { installFetchScenario } from '../../../support/mocks/create-fetch-scenario';

const scenario = installFetchScenario();
const entities = en.environments.entities;

interface PanelCase {
  readonly panel: string;
  readonly transportKind: Environment['transportKind'];
  readonly config: Environment['config'];
  readonly field: string;
  readonly save: string;
  /** Appended before Save, and again while the save is in flight. */
  readonly stored: string;
  readonly savedConfig: Environment['config'];
}

const PANELS: readonly PanelCase[] = [
  {
    panel: 'ssh-panel',
    transportKind: 'ssh',
    config: { host: 'build' },
    field: entities.add.sshHostLabel,
    save: entities.ssh.save,
    stored: 'build',
    savedConfig: { host: 'build-1' },
  },
  {
    panel: 'container-panel',
    transportKind: 'container',
    config: { image: 'mango' },
    field: entities.container.imageLabel,
    save: entities.container.save,
    stored: 'mango',
    savedConfig: { image: 'mango-1' },
  },
  {
    panel: 'direct-url-panel',
    transportKind: 'http',
    config: { baseUrl: 'http://127.0.0.1:80' },
    field: entities.directUrl.baseUrlLabel,
    save: entities.directUrl.tokenSave,
    stored: 'http://127.0.0.1:80',
    savedConfig: { baseUrl: 'http://127.0.0.1:80-1' },
  },
];

describe.each(PANELS)(
  '$panel',
  ({ panel, transportKind, config, field, save, stored, savedConfig }) => {
    /** Mounts the card, types "-1", and presses Save; the save waits for `finishSave`. */
    async function saveAnEdit() {
      const environment: Environment = {
        id: 'box',
        name: 'Box',
        transportKind,
        config,
        enabled: true,
        allowInstalls: false,
        virtual: false,
        createdAt: 1,
        updatedAt: 1,
        status: { state: 'disconnected' },
      };
      scenario
        .respondWithJson('GET', '/api/environments', { body: [environment] })
        .respondWithJson('PUT', '/api/environments/box', {
          body: { ...environment, config: savedConfig },
        });
      const respond = scenario.fetchMock.getMockImplementation();
      if (!respond) throw new Error('expected the scenario to answer requests');
      const saving = Promise.withResolvers<void>();
      let saveRequested = false;
      scenario.fetchMock.mockImplementation(async (input, init) => {
        if (init?.method?.toUpperCase() === 'PUT') {
          saveRequested = true;
          await saving.promise;
        }
        return respond(input, init);
      });

      render(<EnvironmentEntitiesOverview />);
      const card = await screen.findByTestId(panel);
      const input = within(card).getByLabelText<HTMLInputElement>(field);
      const button = within(card).getByRole('button', { name: save });
      await userEvent.type(input, '-1');
      await userEvent.click(button);
      await waitFor(() => expect(saveRequested).toBe(true));

      const finishSave = async () => {
        await act(async () => {
          saving.resolve();
          await saving.promise;
        });
        await flushAsyncRender();
        await waitFor(() => expect(button).not.toHaveAttribute('aria-busy'));
      };
      return { input, button, finishSave };
    }

    it('keeps what was typed while the save was in flight', async () => {
      const { input, button, finishSave } = await saveAnEdit();
      await userEvent.type(input, '2');
      // Only the direct-URL panel has one: a token is a second field its save clears.
      const token = screen.queryByLabelText<HTMLInputElement>(entities.directUrl.tokenLabel);
      if (token) await userEvent.type(token, 'secret');
      await finishSave();

      expect(input).toHaveValue(`${stored}-12`);
      if (token) expect(token).toHaveValue('secret');
      expect(button).toBeEnabled();
    });

    it('follows the stored config again once the save has landed', async () => {
      const { input, button, finishSave } = await saveAnEdit();
      await finishSave();

      expect(input).toHaveValue(`${stored}-1`);
      expect(button).toBeDisabled();
    });
  }
);
