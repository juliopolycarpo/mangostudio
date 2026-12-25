/**
 * The library page's bulk action never opens a review the API would refuse: a
 * preview takes a limited number of resources, and "select all" does not.
 */

import { describe, expect, it } from 'bun:test';

import { DEFAULT_APP_SETTINGS } from '@mangostudio/shared/app-settings';
import { en } from '@mangostudio/shared/i18n';
import { PROPAGATION_PREVIEW_MAX_RESOURCES } from '@mangostudio/shared/library/values';
import userEvent from '@testing-library/user-event';

import { MatrixPage } from '../../../../src/features/library/components/MatrixPage';
import { screen, waitFor } from '../../../support/harness/render';
import { renderWithRouter } from '../../../support/harness/render-with-router';
import { installFetchScenario } from '../../../support/mocks/create-fetch-scenario';
import { location, resource, TARGETS } from './fixtures';

const scenario = installFetchScenario();
const LIMIT_NOTE = `Select at most ${PROPAGATION_PREVIEW_MAX_RESOURCES} to propagate at once.`;

/** Shows `count` skills and ticks "select all". */
async function selectAllOf(count: number) {
  const resources = Array.from({ length: count }, (_, index) => {
    const slug = `skill-${String(index).padStart(3, '0')}`;
    return resource({ ref: { kind: 'skill', slug }, key: `skill:${slug}` });
  });
  scenario
    .respondWithJson('GET', '/api/environments', { body: [] })
    .respondWithJson('GET', '/api/settings/app', { body: DEFAULT_APP_SETTINGS })
    .respondWithJson('GET', '/api/library/targets', { body: TARGETS })
    .respondWithJson('GET', '/api/library/locations', { body: [location()] })
    .respondWithJson('GET', '/api/library/resources?kind=skill', {
      body: { resources, unreadableEntries: [], locationDiagnostics: [] },
    });
  await renderWithRouter(<MatrixPage kind="skill" />);
  const selectAll = await screen.findByRole('checkbox', { name: en.library.matrix.selectAll });
  await userEvent.setup().click(selectAll);
  expect(screen.getByTestId('selected-count')).toHaveTextContent(`${count} selected`);
}

describe('MatrixPage bulk propagation', () => {
  it('stops a selection over the limit and says how many fit', async () => {
    await selectAllOf(PROPAGATION_PREVIEW_MAX_RESOURCES + 1);

    expect(screen.getByRole('button', { name: en.library.matrix.propagate })).toBeDisabled();
    expect(screen.getByText(LIMIT_NOTE)).toBeInTheDocument();
  });

  it('keeps the selection and returns focus to the button when the wizard is cancelled', async () => {
    await selectAllOf(2);
    scenario.respondWithJson('POST', '/api/library/propagate/preview', { status: 503, body: {} });
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: en.library.matrix.propagate }));
    await screen.findByRole('dialog');

    await user.keyboard('{Escape}');

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(screen.getByTestId('selected-count')).toHaveTextContent('2 selected');
    expect(screen.getByRole('button', { name: en.library.matrix.propagate })).toHaveFocus();
  });

  it('offers a selection of exactly the limit', async () => {
    await selectAllOf(PROPAGATION_PREVIEW_MAX_RESOURCES);

    expect(screen.getByRole('button', { name: en.library.matrix.propagate })).toBeEnabled();
    expect(screen.queryByText(LIMIT_NOTE)).not.toBeInTheDocument();
  });
});
