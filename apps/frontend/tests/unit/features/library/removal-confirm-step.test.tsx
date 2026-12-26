/**
 * The confirm step of a removal that spans machines: `~/.claude/skills/gh` is
 * the same path on each of them, so the row has to say whose copy goes.
 */

import { describe, expect, it, spyOn } from 'bun:test';

import type { RemovalLocation, RemovalPreview } from '@mangostudio/shared/library';

import { RemovalConfirmStep } from '../../../../src/features/library/components/RemovalConfirmStep';
import { removalKey } from '../../../../src/features/library/removal';
import { render, screen } from '../../../support/harness/render';

function copyOn(environmentId: string): RemovalLocation {
  return {
    environmentId,
    locationId: 'claude-skills',
    targetIds: [],
    operation: 'remove',
    path: '/home/dev/.claude/skills/gh',
    contentHash: 'a3f9c1',
    modifiedAtMs: 1_700_000_000_000,
    eliminatesContentGroup: true,
  };
}

const preview: RemovalPreview = {
  previewToken: 'token',
  stateHash: 'state',
  entries: [
    {
      resourceKey: 'skill:gh',
      ref: { kind: 'skill', slug: 'gh' },
      divergence: 'uniform',
      locations: [copyOn('local'), copyOn('wsl-ubuntu')],
      instancePlacements: [
        { environmentId: 'local', locationId: 'claude-skills' },
        { environmentId: 'wsl-ubuntu', locationId: 'claude-skills' },
      ],
      wouldRemoveLastCopy: true,
    },
  ],
  staleStagedRemovals: [],
};

function renderConfirm(removing: readonly string[], shown: RemovalPreview = preview) {
  render(
    <RemovalConfirmStep
      preview={shown}
      draft={{
        removing: new Set(
          removing.map((environmentId) => removalKey('skill:gh', environmentId, 'claude-skills'))
        ),
        acknowledged: new Set(),
      }}
      environmentName={(id) => `machine ${id}`}
      onToggleAcknowledgement={() => undefined}
    />
  );
}

/** The warning's rows that name the version, one per `<li>`. */
const versionRows = () =>
  screen.getAllByRole('listitem').filter((item) => item.textContent?.includes('a3f9c1'));

describe('RemovalConfirmStep', () => {
  it('lists a version once, with its places, when all its identical copies go', () => {
    renderConfirm(['local', 'wsl-ubuntu']);

    const [row, ...rest] = versionRows();
    expect(rest).toHaveLength(0);
    expect(row).toHaveTextContent(
      'Skill gh, version a3f9c1…: all 2 copies are removed, so this content will exist nowhere else.'
    );
    expect(row).not.toHaveTextContent('only copy');
    expect(row).toHaveTextContent('machine local · /home/dev/.claude/skills/gh');
    expect(row).toHaveTextContent('machine wsl-ubuntu · /home/dev/.claude/skills/gh');
  });

  it('calls a copy the only one when its version has no other', () => {
    renderConfirm(['local'], {
      ...preview,
      entries: [{ ...preview.entries[0], locations: [copyOn('local')] }],
    });

    expect(versionRows()[0]).toHaveTextContent(
      'Skill gh, version a3f9c1…: its only copy is removed, so this content will exist nowhere else.'
    );
  });

  it('names the machine of each copy when one location is removed on two', () => {
    const consoleError = spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      render(
        <RemovalConfirmStep
          preview={preview}
          draft={{
            removing: new Set([
              removalKey('skill:gh', 'local', 'claude-skills'),
              removalKey('skill:gh', 'wsl-ubuntu', 'claude-skills'),
            ]),
            acknowledged: new Set(),
          }}
          environmentName={(id) => `machine ${id}`}
          onToggleAcknowledgement={() => undefined}
        />
      );

      const [local, remote] = screen.getAllByTestId('removal-summary-row');
      expect(local).toHaveTextContent('machine local · /home/dev/.claude/skills/gh');
      expect(remote).toHaveTextContent('machine wsl-ubuntu · /home/dev/.claude/skills/gh');
      // React reports a duplicate key here.
      expect(consoleError).not.toHaveBeenCalled();
    } finally {
      consoleError.mockRestore();
    }
  });
});
