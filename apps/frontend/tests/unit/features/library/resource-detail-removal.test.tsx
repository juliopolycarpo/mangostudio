/**
 * Removing the last copy from the resource page. The hub then answers "not
 * found" for the resource, and the backup named in the result is the only copy
 * left, so the page must not take the result away.
 */

import { describe, expect, it } from 'bun:test';

import { DEFAULT_APP_SETTINGS } from '@mangostudio/shared/app-settings';
import { en } from '@mangostudio/shared/i18n';
import type { RemovalApply, RemovalPreview } from '@mangostudio/shared/library';
import userEvent from '@testing-library/user-event';

import { ResourceDetail } from '../../../../src/features/library/components/ResourceDetail';
import { screen, waitFor } from '../../../support/harness/render';
import { renderWithRouter } from '../../../support/harness/render-with-router';
import { installFetchScenario } from '../../../support/mocks/create-fetch-scenario';
import { createFakeUndoEndpoint } from './fake-undo-endpoint';
import { instance, resource } from './fixtures';

const RESOURCE_PATHS = ['/api/library/resources/skill:gh', '/api/library/resources/skill%3Agh'];
const COPY_PATH = '/home/dev/.claude/skills/gh';

const preview: RemovalPreview = {
  previewToken: 'token',
  stateHash: 'state',
  entries: [
    {
      resourceKey: 'skill:gh',
      ref: { kind: 'skill', slug: 'gh' },
      divergence: 'single',
      locations: [
        {
          environmentId: 'local',
          locationId: 'claude-skills',
          targetIds: [],
          operation: 'remove',
          path: COPY_PATH,
          contentHash: 'a3f9c1',
          modifiedAtMs: 1_700_000_000_000,
          eliminatesContentGroup: true,
        },
      ],
      instancePlacements: [{ environmentId: 'local', locationId: 'claude-skills' }],
      wouldRemoveLastCopy: true,
    },
  ],
  staleStagedRemovals: [],
};

const lastCopyRemoved: RemovalApply = {
  partial: false,
  backups: [{ environmentId: 'local', backupId: 'backup-a' }],
  removed: [
    {
      environmentId: 'local',
      resourceKey: 'skill:gh',
      locationId: 'claude-skills',
      path: COPY_PATH,
      contentHash: 'a3f9c1',
      lastCopy: true,
    },
  ],
  kept: [],
  failed: [],
};

const scenario = installFetchScenario();

/** Opens the page on a skill with one copy and removes that copy through the wizard. */
async function removeLastCopy() {
  scenario
    .respondWithJson('GET', '/api/environments', { body: [] })
    .respondWithJson('GET', '/api/settings/app', { body: DEFAULT_APP_SETTINGS })
    .respondWithJson('GET', '/api/library/targets', { body: [] })
    .respondWithJson('GET', '/api/library/locations', {
      body: [
        {
          id: 'claude-skills',
          kind: 'skill',
          scope: 'agent',
          strategy: 'directory',
          format: 'skill-md',
          path: '/home/dev/.claude/skills',
          available: true,
          count: 1,
        },
      ],
    })
    .respondWithJson('POST', '/api/library/removal/preview', { body: preview })
    .respondWithJson('POST', '/api/library/removal/apply', { body: lastCopyRemoved });
  const present = { body: resource({ instances: [instance({ locationId: 'claude-skills' })] }) };
  for (const path of RESOURCE_PATHS) scenario.respondWithJson('GET', path, present);

  const user = userEvent.setup();
  const { router } = await renderWithRouter(<ResourceDetail resourceKey="skill:gh" />);
  const open = await screen.findByTestId('remove-resource');
  await waitFor(() => expect(open).toBeEnabled());
  await user.click(open);
  await user.click(await screen.findByTestId('removal-row'));
  await user.click(screen.getByTestId('continue-button'));
  await user.click(await screen.findByRole('checkbox'));

  // From here the hub no longer has the resource.
  const gone = { status: 404, body: { error: 'Unknown resource.', code: 'NOT_FOUND' } };
  for (const path of RESOURCE_PATHS) scenario.respondWithJson('GET', path, gone);
  const readsBefore = resourceReads();
  await user.click(screen.getByTestId('remove-button'));
  await waitFor(() => expect(resourceReads()).toBeGreaterThan(readsBefore));
  // Lets the "not found" answer reach the page.
  await new Promise((resolve) => setTimeout(resolve, 50));
  return { user, router, present };
}

function resourceReads(): number {
  return scenario.fetchMock.mock.calls.filter(([input]) => {
    const url = input instanceof Request ? input.url : String(input);
    return RESOURCE_PATHS.some((path) => url.includes(path));
  }).length;
}

describe('ResourceDetail after the last copy is removed', () => {
  it('keeps the result, and its Undo brings the resource back', async () => {
    const { user, present } = await removeLastCopy();

    expect(
      screen.queryByText(en.library.detail.notFound),
      'expected the removal result | received: the "no longer in the library" error'
    ).not.toBeInTheDocument();
    expect(screen.getByTestId('removal-result-panel')).toHaveTextContent(COPY_PATH);

    const undoEndpoint = createFakeUndoEndpoint().install();
    for (const path of RESOURCE_PATHS) scenario.respondWithJson('GET', path, present);
    await user.click(screen.getByTestId('removal-undo-button'));
    await waitFor(() => expect(undoEndpoint.openMachines()).toEqual(['local']));
    undoEndpoint.succeed('local', 'backup-a');
    expect(await screen.findByTestId('removal-undo-result')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: en.library.result.done }));
    expect(screen.queryByTestId('removal-wizard')).not.toBeInTheDocument();
    expect(screen.getByTestId('resource-detail')).toBeInTheDocument();
  });

  it('goes back to the list when the result is closed', async () => {
    const { user, router } = await removeLastCopy();

    await user.click(screen.getByRole('button', { name: en.library.result.done }));
    await waitFor(() =>
      expect(router.state.location.pathname).toBe('/environments/library/skills')
    );
  });
});
