/**
 * The wizard opened with nothing to propagate to.
 *
 * Both openers offer the action unconditionally, so this is the surface that
 * has to tell "no enabled destination" apart from "the preview failed" — the
 * second is a lie, and the Retry it offers cannot fix the first.
 *
 * And the steps it walks: the conflict step is a step only when a resource has
 * more than one readable version, because a step that says "nothing to choose"
 * is a screen to click through for nothing.
 */

import { beforeEach, describe, expect, it, jest } from 'bun:test';

import { en } from '@mangostudio/shared/i18n';
import type { PropagationApply } from '@mangostudio/shared/library';
import { onlineManager } from '@tanstack/react-query';
import userEvent from '@testing-library/user-event';

import { PropagationWizard } from '../../../../src/features/library/components/PropagationWizard';
import {
  act,
  fireEvent,
  flushAsyncRender,
  screen,
  waitFor,
  within,
} from '../../../support/harness/render';
import { renderWithRouter } from '../../../support/harness/render-with-router';
import { installFetchScenario } from '../../../support/mocks/create-fetch-scenario';
import { holdRequest } from '../../../support/mocks/hold-request';
import { createFakeUndoEndpoint } from './fake-undo-endpoint';
import { destination, location, preview, previewEntry, sourceGroup } from './fixtures';

const scenario = installFetchScenario();

describe('PropagationWizard without candidate destinations', () => {
  beforeEach(() => {
    scenario.respondWithJson('GET', '/api/library/locations', { body: [] });
  });

  it('explains the empty destination list instead of reporting a failed preview', async () => {
    await renderWithRouter(
      <PropagationWizard resourceKeys={['skill:gh']} locationIds={[]} onClose={() => undefined} />
    );

    // `find*`, not `get*`: the locations query resolves after the router's own
    // load settles, and asserting synchronously leaves that state update outside
    // `act` — which prints an "update was not wrapped in act(...)" block while
    // the test still passes.
    expect(await screen.findByTestId('library-empty')).toHaveTextContent(
      en.library.wizard.noDestinations
    );
    expect(screen.queryByTestId('library-error')).not.toBeInTheDocument();
    // Continuing would walk into steps built from a preview that was never asked for.
    expect(screen.getByTestId('continue-button')).toBeDisabled();
  });

  it('never asks the API to preview an empty target list', async () => {
    await renderWithRouter(
      <PropagationWizard resourceKeys={['skill:gh']} locationIds={[]} onClose={() => undefined} />
    );

    // Settle the locations query first, for the same reason as above — and so
    // the assertion below covers every request the component made, not just the
    // ones issued before the first paint.
    await screen.findByTestId('library-empty');

    // The contract requires at least one target, so the request the guard
    // prevents would come back 422.
    const previewCalls = scenario.fetchMock.mock.calls.filter(([input]) =>
      // eslint-disable-next-line @typescript-eslint/no-base-to-string -- The mock records the request target using JavaScript string conversion.
      String(input).includes('/library/propagate/preview')
    );
    expect(previewCalls).toEqual([]);
  });
});

const divergent = preview([
  previewEntry({
    sourceGroups: [
      sourceGroup({ contentHash: 'a3f9c1', instanceCount: 3 }),
      sourceGroup({
        contentHash: '7c21e8',
        instanceCount: 1,
        placements: [{ environmentId: 'local', locationId: 'cursor-skills' }],
        contentLocationId: 'cursor-skills',
      }),
    ],
  }),
]);

/** Registers a one-destination library whose preview is `answer`. */
function respondWithPreview(answer: ReturnType<typeof preview>) {
  return scenario
    .respondWithJson('GET', '/api/environments', { body: [] })
    .respondWithJson('GET', '/api/library/locations', { body: [location()] })
    .respondWithJson('POST', '/api/library/propagate/preview', { body: answer });
}

describe('PropagationWizard steps', () => {
  it.each([false, true])(
    'requires a fresh decision after an incomplete reconnect refresh (retry fails: %s)',
    async (retryFails) => {
      respondWithPreview(divergent);
      const onlineBefore = onlineManager.isOnline();
      try {
        await renderWithRouter(
          <PropagationWizard
            resourceKeys={['skill:gh']}
            locationIds={['agents-skills']}
            onClose={() => undefined}
          />
        );
        await userEvent.setup().click(await screen.findByTestId('keep-per-location'));
        expect(screen.getByTestId('continue-button')).toBeEnabled();

        const incomplete = {
          ...divergent,
          previewToken: 'incomplete',
          entries: divergent.entries.map((entry) => ({ ...entry, sourceScanIncomplete: true })),
        };
        scenario.respondWithJson('POST', '/api/library/propagate/preview', { body: incomplete });
        act(() => {
          onlineManager.setOnline(false);
          onlineManager.setOnline(true);
        });

        expect(
          await screen.findByText(en.library.conflict.keepPerLocation.scanIncomplete)
        ).toBeInTheDocument();
        expect(screen.getByTestId('continue-button')).toBeDisabled();
        expect(screen.getByTestId('stale-preview')).toBeInTheDocument();

        const user = userEvent.setup();
        if (retryFails) {
          scenario.respondWithJson('POST', '/api/library/propagate/preview', {
            status: 500,
            body: { error: 'injected preview failure', code: 'INTERNAL' },
          });
        }
        await user.click(screen.getByRole('button', { name: en.library.wizard.restale }));
        expect(screen.queryByTestId('stale-preview')).not.toBeInTheDocument();
        if (retryFails) {
          expect(await screen.findByTestId('library-error')).toBeInTheDocument();
          scenario.respondWithJson('POST', '/api/library/propagate/preview', { body: incomplete });
          act(() => {
            onlineManager.setOnline(false);
            onlineManager.setOnline(true);
          });
          expect(await screen.findByTestId('conflict-step')).toBeInTheDocument();
        }
        await user.click(screen.getAllByTestId('adopt-group')[0]);
        expect(screen.getByTestId('continue-button')).toBeEnabled();
      } finally {
        onlineManager.setOnline(onlineBefore);
      }
    }
  );

  it('opens on the destinations when every resource has one readable version', async () => {
    respondWithPreview(preview());
    const onClose = jest.fn();

    await renderWithRouter(
      <PropagationWizard
        resourceKeys={['skill:gh']}
        locationIds={['agents-skills']}
        onClose={onClose}
      />
    );

    expect(await screen.findByTestId('destination-step')).toBeInTheDocument();
    expect(screen.queryByTestId('conflict-step')).not.toBeInTheDocument();
    // Destinations, review, result: no segment for a step that is not coming.
    const steps = within(screen.getByRole('list', { name: /Propagate skill gh/ })).getAllByRole(
      'listitem'
    );
    expect(steps).toHaveLength(3);
    expect(steps[0]).toHaveTextContent(en.library.wizard.stepDestinations);
    expect(steps[0]).toHaveAttribute('aria-current', 'step');

    // Named by its kind and its name, never the internal `kind:name` id.
    expect(screen.getByRole('dialog', { name: 'Propagate skill gh' })).toBeInTheDocument();

    // The first step has no Back to go to, so the footer closes the flow the way
    // every other dialog does: Cancel, then the primary.
    expect(screen.queryByRole('button', { name: en.library.wizard.back })).not.toBeInTheDocument();
    await userEvent.setup().click(screen.getByRole('button', { name: en.library.wizard.cancel }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('keeps the conflict step as the first one when a resource diverges', async () => {
    respondWithPreview(divergent);

    await renderWithRouter(
      <PropagationWizard
        resourceKeys={['skill:gh']}
        locationIds={['agents-skills']}
        onClose={() => undefined}
      />
    );

    expect(await screen.findByTestId('conflict-step')).toBeInTheDocument();
    const steps = within(screen.getByRole('list', { name: /Propagate skill gh/ })).getAllByRole(
      'listitem'
    );
    expect(steps).toHaveLength(4);
    expect(steps[0]).toHaveTextContent(en.library.wizard.stepConflict);
    expect(steps[0]).toHaveAttribute('aria-current', 'step');
    expect(screen.getByTestId('continue-button')).toBeDisabled();
  });
});

const twoMachineApply: PropagationApply = {
  partial: false,
  backups: [
    { environmentId: 'local', backupId: 'backup-a' },
    { environmentId: 'wsl-ubuntu', backupId: 'backup-b' },
  ],
  applied: [],
  skipped: [],
  failed: [],
};

/** Walks a single-version propagation to its result panel. */
async function applyToResult(user: ReturnType<typeof userEvent.setup>): Promise<void> {
  await renderWithRouter(
    <PropagationWizard
      resourceKeys={['skill:gh']}
      locationIds={['agents-skills']}
      onClose={() => undefined}
    />
  );
  await user.click(await screen.findByTestId('destination-row'));
  await user.click(screen.getByTestId('continue-button'));
  await user.click(screen.getByTestId('apply-button'));
  await screen.findByTestId('result-panel');
}

describe('PropagationWizard result', () => {
  it('stays while the apply, and then an undo, has not answered', async () => {
    respondWithPreview(preview()).respondWithJson('POST', '/api/library/propagate/apply', {
      body: twoMachineApply,
    });
    const held = holdRequest(scenario, 'POST', '/api/library/propagate/apply');
    const undoEndpoint = createFakeUndoEndpoint().install();
    const onClose = jest.fn();
    const user = userEvent.setup();
    await renderWithRouter(
      <PropagationWizard
        resourceKeys={['skill:gh']}
        locationIds={['agents-skills']}
        onClose={onClose}
      />
    );
    await user.click(await screen.findByTestId('destination-row'));
    await user.click(screen.getByTestId('continue-button'));
    await user.click(screen.getByTestId('apply-button'));

    for (const name of [en.library.wizard.cancel, en.library.wizard.back]) {
      expect(screen.getByRole('button', { name }), `"${name}" during the apply`).toBeDisabled();
    }
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose, 'closed during the apply').not.toHaveBeenCalled();

    act(held.release);
    const [local] = await screen.findAllByTestId('backup-handle');
    await user.click(within(local).getByTestId('undo-button'));
    await waitFor(() => expect(undoEndpoint.openMachines()).toEqual(['local']));

    const done = screen.getByRole('button', { name: en.library.result.done });
    expect(done, '"Done" during the undo').toBeDisabled();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose, 'closed during the undo').not.toHaveBeenCalled();

    undoEndpoint.succeed('local', 'backup-a');
    await waitFor(() => expect(done).toBeEnabled());
  });

  it('keeps the backups in reach when the preview after the apply fails', async () => {
    respondWithPreview(preview()).respondWithJson('POST', '/api/library/propagate/apply', {
      body: twoMachineApply,
    });
    // The apply invalidates the preview; only that second read fails.
    let previewReads = 0;
    const scenarioFetch = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.includes('/library/propagate/preview')) {
        previewReads += 1;
        if (previewReads > 1) {
          return Promise.resolve(
            Response.json({ error: 'injected preview failure', code: 'INTERNAL' }, { status: 500 })
          );
        }
      }
      return scenarioFetch(input, init);
    }) as typeof fetch;

    await applyToResult(userEvent.setup());
    await waitFor(() => expect(previewReads).toBe(2));
    await flushAsyncRender();

    expect(screen.queryByTestId('library-error')).not.toBeInTheDocument();
    expect(screen.getAllByTestId('backup-handle')).toHaveLength(2);
  });

  it("keeps one machine's undo confirmed when another machine's undo fails", async () => {
    respondWithPreview(preview()).respondWithJson('POST', '/api/library/propagate/apply', {
      body: twoMachineApply,
    });
    const undoEndpoint = createFakeUndoEndpoint().install();
    const user = userEvent.setup();

    await applyToResult(user);
    const [local, remote] = screen.getAllByTestId('backup-handle');
    await user.click(within(local).getByTestId('undo-button'));
    await waitFor(() => expect(undoEndpoint.openMachines()).toEqual(['local']));
    undoEndpoint.succeed('local', 'backup-a');
    expect(await within(local).findByTestId('undo-result')).toBeInTheDocument();

    await user.click(within(remote).getByTestId('undo-button'));
    await waitFor(() => expect(undoEndpoint.openMachines()).toEqual(['wsl-ubuntu']));
    undoEndpoint.fail('wsl-ubuntu');
    expect(await within(remote).findByText(en.library.result.undoError)).toBeInTheDocument();

    expect(within(local).getByTestId('undo-result')).toBeInTheDocument();
    expect(within(local).queryByText(en.library.result.undoError)).not.toBeInTheDocument();
  });
});

describe('PropagationWizard with two resources that are one file', () => {
  /** `gh-old` links to `gh` at the destination; each resource has one version. */
  const aliased = (oldVersion: string) =>
    preview(
      ['a3f9c1', oldVersion].map((contentHash, index) => {
        const slugs = ['gh', 'gh-old'];
        return previewEntry({
          resourceKey: `skill:${slugs[index]}`,
          ref: { kind: 'skill', slug: slugs[index] ?? '' },
          sourceGroups: [sourceGroup({ contentHash })],
          destinations: [
            destination({
              outcomes: [{ winnerContentHash: contentHash, operation: 'overwrite' }],
              alsoChanges: [
                {
                  resourceKey: `skill:${slugs[1 - index]}`,
                  locationId: 'agents-skills',
                  path: '/home/dev/.agents/skills',
                },
              ],
            }),
          ],
        });
      })
    );

  it.each([
    { versions: 'different', oldVersion: '7c21e8', refused: true },
    { versions: 'equal', oldVersion: 'a3f9c1', refused: false },
  ])('refuses to apply $versions versions: $refused', async ({ oldVersion, refused }) => {
    respondWithPreview(aliased(oldVersion));
    const user = userEvent.setup();
    await renderWithRouter(
      <PropagationWizard
        resourceKeys={['skill:gh', 'skill:gh-old']}
        locationIds={['agents-skills']}
        onClose={() => undefined}
      />
    );
    await user.click(await screen.findByTestId('destination-row'));
    await user.click(screen.getByTestId('continue-button'));

    expect(screen.getByTestId<HTMLButtonElement>('apply-button').disabled).toBe(refused);
    expect(screen.queryByTestId('clashing-resources')?.textContent ?? '').toBe(
      refused ? en.library.review.clashing.replace('{resources}', 'Skill gh, Skill gh-old') : ''
    );
  });
});

describe('PropagationWizard when the machines cannot be listed', () => {
  it('reports the failure and lets Retry ask again', async () => {
    respondWithPreview(preview()).respondWithJson('GET', '/api/environments', {
      status: 500,
      body: { error: 'injected environments failure', code: 'INTERNAL' },
    });

    await renderWithRouter(
      <PropagationWizard
        resourceKeys={['skill:gh']}
        locationIds={['agents-skills']}
        onClose={() => undefined}
      />
    );

    expect(await screen.findByTestId('library-error')).toHaveTextContent(
      en.library.wizard.environmentsError
    );
    scenario.respondWithJson('GET', '/api/environments', { body: [] });
    await userEvent.click(screen.getByRole('button', { name: en.library.matrix.retry }));
    expect(await screen.findByTestId('destination-step')).toBeInTheDocument();
  });
});

describe('PropagationWizard choices', () => {
  const openWizard = () =>
    renderWithRouter(
      <PropagationWizard
        resourceKeys={['subagent:reviewer']}
        locationIds={['claude-agents', 'codex-agents']}
        onClose={() => undefined}
      />
    );

  /** A subagent in two versions, offered to a Markdown and a TOML location. */
  const divergentSubagent = preview([
    previewEntry({
      resourceKey: 'subagent:reviewer',
      ref: { kind: 'subagent', slug: 'reviewer' },
      sourceGroups: [
        sourceGroup({ contentHash: 'a3f9c1' }),
        sourceGroup({ contentHash: '7c21e8', contentLocationId: 'codex-agents' }),
      ],
      destinations: [
        destination({
          locationId: 'claude-agents',
          targetIds: ['claude'],
          currentContentHash: 'a3f9c1',
        }),
        destination({ locationId: 'codex-agents', targetIds: ['codex'], toFormat: 'toml-agent' }),
      ],
    }),
  ]);

  it('asks for no destination when all copies stay different', async () => {
    respondWithPreview(divergentSubagent);
    const user = userEvent.setup();
    await openWizard();

    await user.click(await screen.findByTestId('keep-per-location'));
    await user.click(screen.getByTestId('continue-button'));

    expect(screen.queryByTestId('destination-step')).not.toBeInTheDocument();
    expect(screen.getByTestId('review-summary')).toHaveTextContent(en.library.review.keptOnly);
    expect(screen.getByTestId('apply-button')).toBeEnabled();

    await user.click(screen.getByRole('button', { name: en.library.wizard.back }));
    expect(screen.getByTestId('conflict-step')).toBeInTheDocument();
  });

  it('keeps the edited text while another version is looked at', async () => {
    respondWithPreview(divergentSubagent);
    const user = userEvent.setup();
    await openWizard();

    await user.click(await screen.findByTestId('edit-then-adopt'));
    await user.type(screen.getByRole('textbox'), 'merged by hand');
    await user.click(screen.getAllByTestId('adopt-group')[0]);
    await user.click(screen.getByTestId('edit-then-adopt'));

    expect(screen.getByRole('textbox')).toHaveValue('merged by hand');

    // The version looked at in between is not what gets written.
    await user.click(screen.getByTestId('continue-button'));
    await user.click(screen.getAllByTestId('destination-row')[0]);
    await user.click(screen.getByTestId('continue-button'));
    expect(screen.getByTestId('review-row')).toHaveAttribute('data-operation', 'overwrite');
    expect(screen.queryByTestId('overwrite-diff')).not.toBeInTheDocument();
  });

  it('does not apply one edit to destinations of two formats', async () => {
    respondWithPreview(divergentSubagent);
    const user = userEvent.setup();
    await openWizard();

    await user.click(await screen.findByTestId('edit-then-adopt'));
    await user.type(screen.getByRole('textbox'), 'merged by hand');
    await user.click(screen.getByTestId('continue-button'));
    const [markdown, toml] = screen.getAllByTestId('destination-row');
    await user.click(markdown);
    await user.click(toml);
    await user.click(screen.getByTestId('continue-button'));

    expect(screen.getByTestId('mixed-edit-formats')).toHaveTextContent('Subagent reviewer');
    expect(screen.getByTestId('apply-button')).toBeDisabled();

    await user.click(screen.getByRole('button', { name: en.library.wizard.back }));
    await user.click(screen.getAllByTestId('destination-row')[1]);
    await user.click(screen.getByTestId('continue-button'));
    expect(screen.queryByTestId('mixed-edit-formats')).not.toBeInTheDocument();
    expect(screen.getByTestId('apply-button')).toBeEnabled();
  });
});
