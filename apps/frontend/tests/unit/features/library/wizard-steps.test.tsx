/**
 * The wizard steps as a user meets them.
 *
 * These cover the four claims the flow rests on: a divergence cannot be walked
 * past, a location serving two agents says so, a destination nobody can write
 * to is disabled with its reason, and an overwrite shows what it replaces.
 */

import { describe, expect, it, jest } from 'bun:test';

import { en } from '@mangostudio/shared/i18n';
import type { PropagationBlockedReason } from '@mangostudio/shared/library';
import userEvent from '@testing-library/user-event';

import { ConflictStep } from '../../../../src/features/library/components/ConflictStep';
import { DestinationStep } from '../../../../src/features/library/components/DestinationStep';
import { ReviewStep } from '../../../../src/features/library/components/ReviewStep';
import {
  destinationKey,
  initialDraft,
  unresolvedEntries,
} from '../../../../src/features/library/propagation';
import { formatMessage } from '../../../../src/lib/i18n-format';
import { flushAsyncRender, screen, within } from '../../../support/harness/render';
import { renderWithRouter } from '../../../support/harness/render-with-router';
import { destination, preview, previewEntry, sourceGroup } from './fixtures';

const divergentPreview = preview([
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

describe('ConflictStep', () => {
  it('disables keeping versions while a source scan is incomplete', async () => {
    const incomplete = preview(
      divergentPreview.entries.map((entry) => ({ ...entry, sourceScanIncomplete: true }))
    );
    const draft = initialDraft(incomplete);

    await renderWithRouter(
      <ConflictStep
        preview={incomplete}
        draft={draft}
        unresolved={unresolvedEntries(incomplete, draft)}
        onResolve={() => undefined}
      />
    );

    expect(screen.getByTestId('keep-per-location')).toBeDisabled();
    expect(screen.getByText(en.library.conflict.keepPerLocation.scanIncomplete)).toBeVisible();
  });

  it('offers no default winner and reports the resource as unresolved', async () => {
    const draft = initialDraft(divergentPreview);

    await renderWithRouter(
      <ConflictStep
        preview={divergentPreview}
        draft={draft}
        unresolved={unresolvedEntries(divergentPreview, draft)}
        onResolve={() => undefined}
      />
    );

    // 009 rejects an apply without a named winner, so the step has to keep the
    // user here rather than let them meet that error later.
    expect(screen.getByTestId('unresolved-count')).toHaveTextContent('1');
    expect(screen.getByTestId('conflict-entry')).toHaveAttribute('data-resolved', 'false');
    for (const radio of screen.getAllByRole('radio')) {
      expect(radio).not.toBeChecked();
    }
  });

  it('offers every choice of a resource as one group, each version under its own name', async () => {
    const draft = initialDraft(divergentPreview);
    await renderWithRouter(
      <ConflictStep
        preview={divergentPreview}
        draft={draft}
        unresolved={unresolvedEntries(divergentPreview, draft)}
        onResolve={() => undefined}
      />
    );

    // Arrow keys move inside one group only, and a screen reader counts its members.
    const groups = screen.getAllByRole<HTMLInputElement>('radio').map((radio) => radio.name);
    expect(new Set(groups)).toEqual(new Set(['resolution:skill:gh']));
    for (const { contentHash } of divergentPreview.entries[0]?.sourceGroups ?? []) {
      expect(
        screen.getByRole('radio', { name: new RegExp(`^${contentHash.slice(0, 6)}`) })
      ).toBeInTheDocument();
    }
  });

  it('marks the resource resolved once a version is chosen', async () => {
    const draft = {
      ...initialDraft(divergentPreview),
      resolutions: {
        'skill:gh': { resolution: 'adopt-group' as const, winnerContentHash: '7c21e8' },
      },
    };

    await renderWithRouter(
      <ConflictStep
        preview={divergentPreview}
        draft={draft}
        unresolved={unresolvedEntries(divergentPreview, draft)}
        onResolve={() => undefined}
      />
    );

    expect(screen.getByTestId('conflict-entry')).toHaveAttribute('data-resolved', 'true');
    expect(screen.queryByTestId('unresolved-count')).not.toBeInTheDocument();
  });

  it('presents keeping the copies different as a real answer', async () => {
    const onResolve = jest.fn();
    const draft = initialDraft(divergentPreview);

    await renderWithRouter(
      <ConflictStep
        preview={divergentPreview}
        draft={draft}
        unresolved={unresolvedEntries(divergentPreview, draft)}
        onResolve={onResolve}
      />
    );

    expect(screen.getByText(en.library.conflict.keepPerLocation.title)).toBeInTheDocument();
    // The explanation is the point: it is a commitment that lasts until one of
    // the contents changes, not a way to dismiss the prompt.
    expect(screen.getByText(en.library.conflict.keepPerLocation.description)).toBeInTheDocument();
  });

  it('does not offer editing a skill, which is a directory', async () => {
    const draft = initialDraft(divergentPreview);

    await renderWithRouter(
      <ConflictStep
        preview={divergentPreview}
        draft={draft}
        unresolved={unresolvedEntries(divergentPreview, draft)}
        onResolve={() => undefined}
      />
    );

    expect(screen.getByTestId('edit-unavailable')).toBeInTheDocument();
    expect(screen.queryByTestId('edit-then-adopt')).not.toBeInTheDocument();
  });
});

describe('DestinationStep', () => {
  it('flags a location that serves more than one agent', async () => {
    const shared = preview([
      previewEntry({
        destinations: [
          destination({ locationId: 'agents-skills', targetIds: ['mangostudio', 'codex'] }),
        ],
      }),
    ]);

    await renderWithRouter(
      <DestinationStep
        environmentName={(id: string) => id}
        preview={shared}
        draft={initialDraft(shared)}
        onToggle={() => undefined}
      />
    );

    // One write covers both; without this notice a user also checks the Codex
    // directory and ends up with a second copy to keep in sync.
    const notice = screen.getByTestId('serves-multiple-targets');
    expect(notice).toHaveTextContent(
      formatMessage(en.library.destination.servesMultipleTargets, {
        targets: en.library.targets.codex,
      })
    );
  });

  it.each([
    { blockedReason: 'read-only-location', id: 'cursor-skills-builtin' },
    { blockedReason: 'location-scan-failed', id: 'cursor-skills' },
    { blockedReason: 'location-disabled', id: 'cursor-skills' },
  ] as const)(
    'disables a destination blocked by $blockedReason and says why',
    async ({ blockedReason, id }) => {
      const blocked = preview([
        previewEntry({
          destinations: [
            destination({
              locationId: id,
              targetIds: ['cursor'],
              blockedReason,
              outcomes: [],
            }),
          ],
        }),
      ]);

      await renderWithRouter(
        <DestinationStep
          environmentName={(id: string) => id}
          preview={blocked}
          draft={initialDraft(blocked)}
          onToggle={() => undefined}
        />
      );

      const row = screen.getByTestId('destination-row');
      expect(within(row).getByRole('checkbox')).toBeDisabled();
      expect(within(row).getByTestId('blocked-reason')).toHaveTextContent(
        en.library.blockedReason[blockedReason]
      );
    }
  );

  // A client older than the hub meets reasons it has no wording for. It must
  // still render the destination, disabled, with the code standing in for text.
  it('degrades to the raw code for a blocked reason this client has no wording for', async () => {
    const unknownReason = 'reason-from-a-newer-hub' as PropagationBlockedReason;
    const blocked = preview([
      previewEntry({
        destinations: [
          destination({ locationId: 'cursor-skills', blockedReason: unknownReason, outcomes: [] }),
        ],
      }),
    ]);

    await renderWithRouter(
      <DestinationStep
        environmentName={(id: string) => id}
        preview={blocked}
        draft={initialDraft(blocked)}
        onToggle={() => undefined}
      />
    );

    const row = screen.getByTestId('destination-row');
    expect(within(row).getByRole('checkbox')).toBeDisabled();
    expect(within(row).getByTestId('blocked-reason')).toHaveTextContent(unknownReason);
  });

  it('sends an unwritable destination to the surface that reported the problem', async () => {
    const unwritable = preview([
      previewEntry({
        destinations: [
          destination({
            locationId: 'claude-skills',
            blockedReason: 'location-unwritable',
            outcomes: [],
          }),
        ],
      }),
    ]);

    await renderWithRouter(
      <DestinationStep
        environmentName={(id: string) => id}
        preview={unwritable}
        draft={initialDraft(unwritable)}
        onToggle={() => undefined}
      />
    );

    expect(
      screen.getByRole('link', { name: en.library.destination.unwritableAction })
    ).toHaveAttribute('href', expect.stringContaining('/environments/agents'));
  });

  // The reminder answers an emptied list. On a screen nobody has touched it is
  // the only warning-toned thing in the dialog, and Continue is already disabled.
  it('asks for at least one destination only once the list has been touched', async () => {
    const single = preview();
    const user = userEvent.setup();

    await renderWithRouter(
      <DestinationStep
        environmentName={(id: string) => id}
        preview={single}
        draft={initialDraft(single)}
        onToggle={() => undefined}
      />
    );

    expect(screen.queryByTestId('no-destination-selected')).toBeNull();

    await user.click(screen.getAllByRole('checkbox')[0]);

    expect(screen.getByTestId('no-destination-selected')).toBeInTheDocument();
  });
});

describe('ReviewStep', () => {
  async function renderReview(previewValue: ReturnType<typeof preview>, ...checked: string[]) {
    const draft = {
      ...initialDraft(previewValue),
      destinations: new Set(checked.map((locationId) => destinationKey('local', locationId))),
    };
    const view = await renderWithRouter(
      <ReviewStep
        preview={previewValue}
        draft={draft}
        onSelectStrategy={() => undefined}
        onToggleAcknowledged={() => undefined}
      />
    );
    // `InstanceDiff` fetches its diff on mount and renders it after the router
    // load has already settled, so without this the update lands outside `act`
    // — a warning that only appears in a loaded full-lane run.
    await flushAsyncRender();
    return view;
  }

  it('shows a diff for an overwrite', async () => {
    const overwriting = preview([
      previewEntry({
        destinations: [
          destination({
            locationId: 'claude-skills',
            currentContentHash: 'old',
            outcomes: [{ winnerContentHash: 'a3f9c1', operation: 'overwrite' }],
          }),
        ],
      }),
    ]);

    await renderReview(overwriting, 'claude-skills');

    // Overwrite is the destructive operation; it never lands unseen.
    expect(screen.getByTestId('overwrite-diff')).toBeInTheDocument();
  });

  it('keeps already-synced destinations visible, collapsed', async () => {
    const synced = preview([
      previewEntry({
        destinations: [
          destination({
            locationId: 'agents-skills',
            currentContentHash: 'a3f9c1',
            outcomes: [{ winnerContentHash: 'a3f9c1', operation: 'noop' }],
          }),
        ],
      }),
    ]);

    await renderReview(synced, 'agents-skills');

    const noop = screen.getByTestId('review-noop');
    expect(noop).toBeInTheDocument();
    // "Already in sync" is a result the user asked for, not an absence.
    expect(noop).not.toHaveAttribute('open');
    expect(noop).toHaveTextContent(en.library.review.groupNoop);
  });

  it('demands a sign-off before a model-drafted conversion can be written', async () => {
    const drafted = preview([
      previewEntry({
        destinations: [
          destination({
            locationId: 'cursor-skills',
            targetIds: ['cursor'],
            toFormat: 'mdc',
            outcomes: [
              {
                winnerContentHash: 'a3f9c1',
                operation: 'adapt-create',
                adaptation: {
                  fromFormat: 'markdown-frontmatter',
                  toFormat: 'mdc',
                  availableStrategies: ['agent'],
                  recommendedStrategy: 'agent',
                },
              },
            ],
          }),
        ],
      }),
    ]);

    await renderReview(drafted, 'cursor-skills');

    expect(screen.getByTestId('adaptation-acknowledge')).not.toBeChecked();
    expect(screen.getByText(en.library.adaptation.strategy.agent)).toBeInTheDocument();
  });

  it('names a converted copy that is in sync by the version it holds', async () => {
    const synced = preview([
      previewEntry({
        destinations: [
          destination({
            locationId: 'cursor-rules',
            currentContentHash: 'wrapped',
            outcomes: [{ winnerContentHash: 'a3f9c1', operation: 'noop' }],
          }),
        ],
      }),
    ]);

    await renderReview(synced, 'cursor-rules');

    const row = screen.getByTestId('review-row');
    expect(row).toHaveTextContent('a3f9c1');
    expect(row).not.toHaveTextContent('wrapp');
  });

  it('summarizes how many files are written and backed up', async () => {
    const mixed = preview([
      previewEntry({
        destinations: [
          destination({
            locationId: 'claude-skills',
            currentContentHash: 'old',
            outcomes: [{ winnerContentHash: 'a3f9c1', operation: 'overwrite' }],
          }),
          destination({
            locationId: 'codex-skills',
            targetIds: ['codex'],
            outcomes: [{ winnerContentHash: 'a3f9c1', operation: 'create' }],
          }),
        ],
      }),
    ]);

    await renderReview(mixed, 'claude-skills', 'codex-skills');

    expect(screen.getByTestId('review-summary')).toHaveTextContent('2');
  });
});
