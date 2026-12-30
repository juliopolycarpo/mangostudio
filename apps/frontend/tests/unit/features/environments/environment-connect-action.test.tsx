/** The one connection button of an environment card, across the states of an attempt. */

import { describe, expect, it } from 'bun:test';

import type { Environment } from '@mangostudio/shared/environments';
import { en } from '@mangostudio/shared/i18n';
import { waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { EnvironmentEntitiesOverview } from '../../../../src/features/environments/components/EnvironmentEntitiesOverview';
import { render, screen, within } from '../../../support/harness/render';
import { installFetchScenario } from '../../../support/mocks/create-fetch-scenario';

const scenario = installFetchScenario();
const labels = en.environments.entities;

function devbox(status: Environment['status']): Environment {
  return {
    id: 'devbox',
    name: 'Devbox',
    transportKind: 'stdio',
    config: { command: 'mangostudio-runtime' },
    enabled: true,
    allowInstalls: false,
    virtual: false,
    createdAt: 1,
    updatedAt: 1,
    status,
  };
}

/**
 * Named fake hub: holds a Connect open like a long attempt, and refuses it once a Disconnect
 * arrives, the way the real one does.
 */
class FakeHubWithSlowConnect {
  readonly requests: string[] = [];
  #refuseConnect: ((response: Response) => void) | undefined;

  constructor(status: Environment['status']) {
    scenario
      .respondWithJson('GET', '/api/environments', { body: [devbox(status)] })
      .respondWithJson('GET', '/api/environments/wsl', {
        body: { available: false, distributions: [], reason: 'not-windows' },
      })
      .respondWithJson('GET', '/api/environments/devbox/runtime', {
        body: { health: null, readAt: null, stale: true, actions: [], slotBytes: null },
      })
      .respondWithJson('POST', '/api/environments/devbox/disconnect', {
        body: devbox({ state: 'disconnected' }),
      });
    const answer = scenario.fetchMock.getMockImplementation();
    if (!answer) throw new Error('expected the fetch scenario to have an implementation');
    scenario.fetchMock.mockImplementation((input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      const action = /devbox\/(connect|disconnect)$/.exec(url)?.[1];
      if (action) this.requests.push(action);
      if (action === 'connect') {
        return new Promise((resolve) => {
          this.#refuseConnect = resolve;
        });
      }
      if (action === 'disconnect') {
        this.#refuseConnect?.(
          Response.json(
            { error: 'Runtime connection was closed.', code: 'CONFLICT', statusCode: 409 },
            { status: 409 }
          )
        );
      }
      return answer(input, init);
    });
  }
}

async function connectionButton(name: string): Promise<HTMLElement> {
  const card = await screen.findByTestId('environment-entity-card');
  return await within(card).findByRole('button', { name });
}

describe('environment connection button', () => {
  it('stops an image pull', async () => {
    const hub = new FakeHubWithSlowConnect({ state: 'connecting', pullingImage: true });
    render(<EnvironmentEntitiesOverview />);

    const button = await connectionButton(labels.disconnect);
    expect(button).toBeEnabled();
    await userEvent.click(button);

    expect(await connectionButton(labels.connect)).toBeEnabled();
    expect(hub.requests).toEqual(['disconnect']);
  });

  it('stops the attempt this card is waiting for, without reporting a failure', async () => {
    const hub = new FakeHubWithSlowConnect({ state: 'disconnected' });
    render(<EnvironmentEntitiesOverview />);

    await userEvent.click(await connectionButton(labels.connect));
    await userEvent.click(await connectionButton(labels.disconnect));

    await waitFor(async () => expect(await connectionButton(labels.connect)).toBeEnabled());
    expect(hub.requests).toEqual(['connect', 'disconnect']);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('does not take a double click on Connect for a Disconnect', async () => {
    const hub = new FakeHubWithSlowConnect({ state: 'disconnected' });
    render(<EnvironmentEntitiesOverview />);

    await userEvent.dblClick(await connectionButton(labels.connect));

    expect(await connectionButton(labels.disconnect)).toBeEnabled();
    expect(hub.requests).toEqual(['connect']);
  });
});
