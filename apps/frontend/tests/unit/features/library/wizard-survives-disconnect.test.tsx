/**
 * A library wizard may hold a result with its Undo, so the page under it must
 * not swap to the "not connected" notice when the machine drops off.
 */

import { describe, expect, it } from 'bun:test';

import { DEFAULT_APP_SETTINGS } from '@mangostudio/shared/app-settings';
import { en } from '@mangostudio/shared/i18n';
import type { QueryClient } from '@tanstack/react-query';
import { useQueryClient } from '@tanstack/react-query';
import userEvent from '@testing-library/user-event';

import { environmentKeys } from '../../../../src/features/environments/queries';
import { MatrixPage } from '../../../../src/features/library/components/MatrixPage';
import { ResourceDetail } from '../../../../src/features/library/components/ResourceDetail';
import { localEnvironment } from '../../../support/fixtures/local-environment';
import { act, screen, waitFor } from '../../../support/harness/render';
import { renderWithRouter } from '../../../support/harness/render-with-router';
import { installFetchScenario } from '../../../support/mocks/create-fetch-scenario';
import { location, resource, TARGETS } from './fixtures';

const scenario = installFetchScenario();
const BOX = { id: 'box', name: 'Box' } as const;

function serveBox(state: 'connected' | 'disconnected') {
  const box = localEnvironment(BOX);
  scenario.respondWithJson('GET', '/api/environments', {
    body: [localEnvironment(), { ...box, status: { ...box.status, state } }],
  });
}

describe.each([
  {
    page: 'resource page',
    ui: <ResourceDetail resourceKey="skill:gh" />,
    openWizard: async (user: ReturnType<typeof userEvent.setup>) => {
      const remove = await screen.findByTestId('remove-resource');
      await waitFor(() => expect(remove).toBeEnabled());
      await user.click(remove);
    },
  },
  {
    page: 'library list',
    ui: <MatrixPage kind="skill" />,
    openWizard: async (user: ReturnType<typeof userEvent.setup>) => {
      await user.click(await screen.findByRole('checkbox', { name: en.library.matrix.selectAll }));
      await user.click(screen.getByRole('button', { name: en.library.matrix.propagate }));
    },
  },
])('$page', ({ ui, openWizard }) => {
  it('keeps an open wizard when the machine disconnects', async () => {
    let queryClient: QueryClient | undefined;
    const CaptureQueryClient = () => {
      queryClient = useQueryClient();
      return null;
    };
    const gh = resource();
    serveBox('connected');
    scenario
      .respondWithJson('GET', '/api/settings/app', { body: DEFAULT_APP_SETTINGS })
      .respondWithJson('GET', '/api/library/targets', { body: TARGETS })
      .respondWithJson('GET', '/api/library/locations?environmentId=box', { body: [location()] })
      .respondWithJson('GET', '/api/library/resources?kind=skill&environmentId=box', {
        body: { resources: [gh], unreadableEntries: [], locationDiagnostics: [] },
      })
      .respondWithJson('GET', '/api/library/resources/skill:gh?environmentId=box', { body: gh })
      .respondWithJson('GET', '/api/library/resources/skill%3Agh?environmentId=box', { body: gh })
      .respondWithJson('POST', '/api/library/removal/preview', { status: 503, body: {} })
      .respondWithJson('POST', '/api/library/propagate/preview', { status: 503, body: {} });
    const user = userEvent.setup();
    await renderWithRouter(
      <>
        <CaptureQueryClient />
        {ui}
      </>,
      '/?environmentId=box'
    );
    await openWizard(user);
    await screen.findByRole('dialog');

    serveBox('disconnected');
    await act(() => queryClient?.invalidateQueries({ queryKey: environmentKeys.entities() }));

    expect(
      queryClient
        ?.getQueryData<Array<{ id: string; status: { state: string } }>>(environmentKeys.entities())
        ?.find((environment) => environment.id === BOX.id)?.status.state
    ).toBe('disconnected');
    expect(
      screen.queryByRole('dialog'),
      'expected the wizard to stay open | received: a page without it'
    ).toBeInTheDocument();
  });
});
