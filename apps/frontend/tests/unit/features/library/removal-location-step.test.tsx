/**
 * Step 1 of the removal wizard shows a blocked location with its reason.
 *
 * A location the user switched off is previewed as blocked instead of failing
 * the whole request, so the row has to explain itself and stay out of reach.
 */

import { describe, expect, it } from 'bun:test';

import { en } from '@mangostudio/shared/i18n';
import type { RemovalBlockedReason, RemovalPreview } from '@mangostudio/shared/library';

import { RemovalLocationStep } from '../../../../src/features/library/components/RemovalLocationStep';
import { initialRemovalDraft, removalKey } from '../../../../src/features/library/removal';
import { screen, within } from '../../../support/harness/render';
import { renderWithRouter } from '../../../support/harness/render-with-router';

function removalPreview(blockedReason: RemovalBlockedReason): RemovalPreview {
  return {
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
            operation: 'blocked',
            blockedReason,
            path: null,
            eliminatesContentGroup: false,
          },
          {
            environmentId: 'local',
            locationId: 'mango-skills',
            targetIds: [],
            operation: 'remove',
            path: '/home/dev/.mango/skills/gh',
            contentHash: 'a3f9c1',
            modifiedAtMs: 1_700_000_000_000,
            eliminatesContentGroup: false,
          },
        ],
        instancePlacements: [{ environmentId: 'local', locationId: 'mango-skills' }],
        wouldRemoveLastCopy: true,
      },
    ],
    staleStagedRemovals: [],
  };
}

describe('RemovalLocationStep', () => {
  it('names a converted copy by the version of its source', async () => {
    const converted = removalPreview('location-disabled');
    converted.entries[0].locations[1].contentHash = 'bbbbbb';
    converted.entries[0].locations[1].comparableHash = 'a3f9c1';

    await renderWithRouter(
      <RemovalLocationStep
        preview={converted}
        draft={{ removing: new Set(), acknowledged: new Set() }}
        environmentName={(id: string) => id}
        onToggle={() => undefined}
      />
    );

    expect(screen.getByText(/a3f9c1/)).toBeInTheDocument();
    expect(screen.queryByText(/bbbbbb/)).toBeNull();
  });

  it('counts the marked copies of a version instead of calling each the only one', async () => {
    const taken = removalPreview('location-disabled');
    const rows = taken.entries[0].locations.map((row) => ({
      ...row,
      operation: 'remove' as const,
      blockedReason: undefined,
      contentHash: 'a3f9c1',
      eliminatesContentGroup: true,
    }));
    taken.entries[0].locations = rows;

    await renderWithRouter(
      <RemovalLocationStep
        preview={taken}
        draft={{
          removing: new Set(
            rows.map((row) => removalKey('skill:gh', row.environmentId, row.locationId))
          ),
          acknowledged: new Set(),
        }}
        environmentName={(id: string) => id}
        onToggle={() => undefined}
      />
    );

    for (const note of screen.getAllByTestId('eliminates-group')) {
      expect(note).toHaveTextContent(
        'All 2 copies of version a3f9c1… are selected. None will be left.'
      );
    }
  });

  it.each(['location-disabled', 'location-scan-failed'] as const)(
    'disables a location blocked by %s and says why, leaving the other row removable',
    async (blockedReason) => {
      await renderWithRouter(
        <RemovalLocationStep
          preview={removalPreview(blockedReason)}
          draft={initialRemovalDraft()}
          environmentName={(id: string) => id}
          onToggle={() => undefined}
        />
      );

      const rows = screen.getAllByTestId('removal-row');
      const blocked = rows.find((row) => row.dataset.locationId === 'claude-skills');
      const removable = rows.find((row) => row.dataset.locationId === 'mango-skills');
      if (!blocked || !removable) {
        throw new Error(
          `expected one row per location | received: ${rows.map((row) => row.dataset.locationId).join(', ')}`
        );
      }

      expect(within(blocked).getByRole('checkbox')).toBeDisabled();
      expect(within(blocked).getByTestId('blocked-reason')).toHaveTextContent(
        en.library.blockedReason[blockedReason]
      );
      expect(within(removable).getByRole('checkbox')).toBeEnabled();
    }
  );

  it('names the path of a location that cannot be read', async () => {
    const taken = removalPreview('location-unreadable');
    const row = taken.entries[0]?.locations[0];
    if (!row) throw new Error('expected a row in the fixture | received none');
    row.reasonPaths = ['/home/dev/.codex/skills'];

    await renderWithRouter(
      <RemovalLocationStep
        preview={taken}
        draft={initialRemovalDraft()}
        environmentName={(id: string) => id}
        onToggle={() => undefined}
      />
    );

    expect(screen.getByTestId('blocked-reason')).toHaveTextContent(
      en.library.blockedReason['location-unreadable'].replace('{paths}', '/home/dev/.codex/skills')
    );
  });

  it('names the other resource that uses the file', async () => {
    const taken = removalPreview('shared-resource');
    const row = taken.entries[0]?.locations[0];
    if (!row) throw new Error('expected a row in the fixture | received none');
    row.removesWith = [
      {
        resourceKey: 'skill:gh-old',
        locationId: 'claude-skills',
        path: '/home/dev/.claude/skills',
      },
    ];

    await renderWithRouter(
      <RemovalLocationStep
        preview={taken}
        draft={initialRemovalDraft()}
        environmentName={(id: string) => id}
        onToggle={() => undefined}
      />
    );

    expect(screen.getByTestId('removes-with')).toHaveTextContent(
      '/home/dev/.claude/skills (Skill gh-old)'
    );
  });

  it('names the copy that goes along with a removed file', async () => {
    const taken = removalPreview('location-disabled');
    const row = taken.entries[0]?.locations[0];
    if (!row) throw new Error('expected a row in the fixture | received none');
    row.removesWith = [
      { resourceKey: 'skill:gh', locationId: 'codex-skills', path: '/home/dev/.codex/skills' },
    ];

    await renderWithRouter(
      <RemovalLocationStep
        preview={taken}
        draft={initialRemovalDraft()}
        environmentName={(id: string) => id}
        onToggle={() => undefined}
      />
    );

    expect(screen.getByTestId('removes-with')).toHaveTextContent('/home/dev/.codex/skills');
  });
});
