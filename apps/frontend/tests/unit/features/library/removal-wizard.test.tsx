/**
 * The removal wizard after the server refuses an apply.
 *
 * A 409 means the preview the draft was built against no longer describes the
 * disk. Pressing Remove again can only reproduce the refusal, so the button has
 * to go out of reach until a fresh preview arrives.
 */

import { describe, expect, it, jest } from 'bun:test';

import { en } from '@mangostudio/shared/i18n';
import type { RemovalApply, RemovalPreview } from '@mangostudio/shared/library';
import userEvent from '@testing-library/user-event';

import { RemovalWizard } from '../../../../src/features/library/components/RemovalWizard';
import { act, fireEvent, screen, waitFor, within } from '../../../support/harness/render';
import { renderWithRouter } from '../../../support/harness/render-with-router';
import { installFetchScenario } from '../../../support/mocks/create-fetch-scenario';
import { holdRequest } from '../../../support/mocks/hold-request';
import { createFakeUndoEndpoint } from './fake-undo-endpoint';

const preview: RemovalPreview = {
  previewToken: 'token',
  stateHash: 'state',
  entries: [
    {
      resourceKey: 'skill:gh',
      ref: { kind: 'skill', slug: 'gh' },
      divergence: 'uniform',
      locations: [
        {
          environmentId: 'local',
          locationId: 'claude-skills',
          targetIds: [],
          operation: 'remove',
          path: '/home/dev/.claude/skills/gh',
          contentHash: 'a3f9c1',
          modifiedAtMs: 1_700_000_000_000,
          eliminatesContentGroup: false,
        },
      ],
      instancePlacements: [
        { environmentId: 'local', locationId: 'claude-skills' },
        { environmentId: 'local', locationId: 'agents-skills' },
      ],
      wouldRemoveLastCopy: false,
    },
  ],
  staleStagedRemovals: [],
};

const scenario = installFetchScenario();

describe('RemovalWizard after a stale rejection', () => {
  it('puts Remove out of reach until a fresh preview arrives', async () => {
    scenario
      .respondWithJson('GET', '/api/environments', { body: [] })
      .respondWithJson('POST', '/api/library/removal/preview', { body: preview })
      .respondWithJson('POST', '/api/library/removal/apply', {
        status: 409,
        body: { error: 'The library changed since this preview was taken.', code: 'VALIDATION' },
      });
    const user = userEvent.setup();

    await renderWithRouter(
      <RemovalWizard
        resourceKeys={['skill:gh']}
        locationIds={['claude-skills']}
        onClose={() => undefined}
      />
    );

    await user.click(await screen.findByTestId('removal-row'));
    await user.click(screen.getByTestId('continue-button'));

    const remove = screen.getByTestId('remove-button');
    expect(remove).toBeEnabled();
    await user.click(remove);

    expect(await screen.findByText(en.library.removal.stale)).toBeInTheDocument();
    // Clicking again would send the same draft against the same refused
    // preview; "Preview again" beside the banner is the only way on.
    expect(screen.getByTestId('remove-button')).toBeDisabled();

    // The fresh read can describe the same disk and carry the same token. The
    // selection starts over, and the rows still have to answer to a click.
    await user.click(screen.getByRole('button', { name: en.library.wizard.restale }));
    const row = await screen.findByTestId('removal-row');
    expect(screen.queryByTestId('stale-preview')).not.toBeInTheDocument();
    expect(screen.getByTestId('continue-button')).toBeDisabled();
    await user.click(row);
    expect(screen.getByTestId('continue-button')).toBeEnabled();
  });
});

const twoMachineRemoval: RemovalApply = {
  partial: false,
  backups: [
    { environmentId: 'local', backupId: 'backup-a' },
    { environmentId: 'wsl-ubuntu', backupId: 'backup-b' },
  ],
  removed: [],
  kept: [],
  failed: [],
};

describe('RemovalWizard while the removal is running', () => {
  it('offers no way out until it answers', async () => {
    scenario
      .respondWithJson('GET', '/api/environments', { body: [] })
      .respondWithJson('POST', '/api/library/removal/preview', { body: preview })
      .respondWithJson('POST', '/api/library/removal/apply', { body: twoMachineRemoval });
    const held = holdRequest(scenario, 'POST', '/api/library/removal/apply');
    const onClose = jest.fn();
    const user = userEvent.setup();
    await renderWithRouter(
      <RemovalWizard
        resourceKeys={['skill:gh']}
        locationIds={['claude-skills']}
        onClose={onClose}
      />
    );
    await user.click(await screen.findByTestId('removal-row'));
    await user.click(screen.getByTestId('continue-button'));
    await user.click(screen.getByTestId('remove-button'));

    for (const name of [en.library.wizard.cancel, en.library.wizard.back]) {
      expect(screen.getByRole('button', { name }), `"${name}" during the removal`).toBeDisabled();
    }
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose, 'closed during the removal').not.toHaveBeenCalled();

    act(held.release);
    expect(await screen.findByTestId('removal-result-panel')).toBeInTheDocument();
  });
});

describe('RemovalWizard with a backup on each of two machines', () => {
  it('reports both restores when they overlap', async () => {
    scenario
      .respondWithJson('GET', '/api/environments', { body: [] })
      .respondWithJson('POST', '/api/library/removal/preview', { body: preview })
      .respondWithJson('POST', '/api/library/removal/apply', { body: twoMachineRemoval });
    const undoEndpoint = createFakeUndoEndpoint().install();
    const user = userEvent.setup();

    await renderWithRouter(
      <RemovalWizard
        resourceKeys={['skill:gh']}
        locationIds={['claude-skills']}
        onClose={() => undefined}
      />
    );
    await user.click(await screen.findByTestId('removal-row'));
    await user.click(screen.getByTestId('continue-button'));
    await user.click(screen.getByTestId('remove-button'));

    const [local, remote] = await screen.findAllByTestId('removal-backup-handle');
    await user.click(within(local).getByTestId('removal-undo-button'));
    await user.click(within(remote).getByTestId('removal-undo-button'));
    await waitFor(() => expect(undoEndpoint.openMachines()).toEqual(['local', 'wsl-ubuntu']));
    undoEndpoint.succeed('local', 'backup-a');
    undoEndpoint.succeed('wsl-ubuntu', 'backup-b');

    expect(await within(remote).findByTestId('removal-undo-result')).toBeInTheDocument();
    expect(await within(local).findByTestId('removal-undo-result')).toBeInTheDocument();
  });
});

describe('RemovalWizard when the machines cannot be listed', () => {
  it('reports the failure and lets Retry ask again', async () => {
    scenario
      .respondWithJson('GET', '/api/environments', {
        status: 500,
        body: { error: 'injected environments failure', code: 'INTERNAL' },
      })
      .respondWithJson('POST', '/api/library/removal/preview', { body: preview });

    await renderWithRouter(
      <RemovalWizard
        resourceKeys={['skill:gh']}
        locationIds={['claude-skills']}
        onClose={() => undefined}
      />
    );

    expect(await screen.findByTestId('library-error')).toHaveTextContent(
      en.library.wizard.environmentsError
    );
    scenario.respondWithJson('GET', '/api/environments', { body: [] });
    await userEvent.click(screen.getByRole('button', { name: en.library.matrix.retry }));
    expect(await screen.findByTestId('removal-row')).toBeInTheDocument();
  });
});

describe('RemovalWizard footer on a later step', () => {
  // The title line has no close button, so every step before the result keeps
  // Cancel in the footer; Back joins it rather than replacing it.
  it('keeps Cancel beside Back', async () => {
    scenario
      .respondWithJson('GET', '/api/environments', { body: [] })
      .respondWithJson('POST', '/api/library/removal/preview', { body: preview });
    const onClose = jest.fn();
    const user = userEvent.setup();

    await renderWithRouter(
      <RemovalWizard
        resourceKeys={['skill:gh']}
        locationIds={['claude-skills']}
        onClose={onClose}
      />
    );

    await user.click(await screen.findByTestId('removal-row'));
    await user.click(screen.getByTestId('continue-button'));

    expect(screen.getByRole('button', { name: en.library.wizard.back })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: en.library.wizard.cancel }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('RemovalWizard footer and title', () => {
  // Every other dialog closes with Cancel then its primary; the first step had no
  // Back to offer and only the header X to leave by.
  it('offers Cancel on the first step, and names the resource by its kind', async () => {
    scenario
      .respondWithJson('GET', '/api/environments', { body: [] })
      .respondWithJson('POST', '/api/library/removal/preview', { body: preview });
    const onClose = jest.fn();
    const user = userEvent.setup();

    await renderWithRouter(
      <RemovalWizard
        resourceKeys={['skill:gh']}
        locationIds={['claude-skills']}
        onClose={onClose}
      />
    );

    expect(await screen.findByRole('dialog', { name: 'Remove skill gh' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: en.library.wizard.back })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: en.library.wizard.cancel }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('RemovalWizard while the environment scope is still loading', () => {
  it('does not preview against a partial machine scope', async () => {
    let resolveEnvironments!: () => void;
    const pendingEnvironments = new Promise<Response>((resolve) => {
      resolveEnvironments = () =>
        resolve(
          new Response(JSON.stringify([]), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })
        );
    });
    const fetchMock = jest.fn((input: RequestInfo | URL) => {
      const url = new URL(input instanceof Request ? input.url : String(input), 'http://localhost');
      if (url.pathname === '/api/environments') return pendingEnvironments;
      if (url.pathname === '/api/library/removal/preview') {
        return Promise.resolve(
          new Response(JSON.stringify(preview), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })
        );
      }
      return Promise.reject(new Error(`[test] Unhandled request: ${url.pathname}`));
    });
    // `vi.stubGlobal` has no Bun equivalent. `bun.setup.ts` reinstates its
    // unreachable `fetch` after every test, so a plain assignment cannot leak.
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    await renderWithRouter(
      <RemovalWizard
        resourceKeys={['skill:gh']}
        locationIds={['claude-skills']}
        onClose={() => undefined}
      />
    );

    // The environment scope is still one machine wide; a preview taken now
    // would miss every other enabled machine's copies.
    expect(await screen.findByTestId('library-loading')).toBeInTheDocument();
    expect(
      // eslint-disable-next-line @typescript-eslint/no-base-to-string -- The mock records the request target using JavaScript string conversion.
      fetchMock.mock.calls.filter(([input]) => String(input).includes('/library/removal/preview'))
    ).toEqual([]);

    resolveEnvironments();

    await screen.findByTestId('removal-row');
    expect(
      // eslint-disable-next-line @typescript-eslint/no-base-to-string -- The mock records the request target using JavaScript string conversion.
      fetchMock.mock.calls.filter(([input]) => String(input).includes('/library/removal/preview'))
    ).not.toEqual([]);
  });
});
