/**
 * The same path and the same location exist on every machine, so a version or a
 * write that names neither can be picked, or written, on the wrong one.
 */

import { describe, expect, it } from 'bun:test';

import userEvent from '@testing-library/user-event';

import { PropagationWizard } from '../../../../src/features/library/components/PropagationWizard';
import { placeLabel } from '../../../../src/features/library/format';
import { screen, waitFor, within } from '../../../support/harness/render';
import { renderWithRouter } from '../../../support/harness/render-with-router';
import { installFetchScenario } from '../../../support/mocks/create-fetch-scenario';
import { destination, location, preview, previewEntry, sourceGroup } from './fixtures';

const scenario = installFetchScenario();

const PATH = '/home/dev/.claude/CLAUDE.md';

function version(contentHash: string, environmentId: string) {
  return sourceGroup({
    contentHash,
    placements: [{ environmentId, locationId: 'claude-instructions' }],
    contentLocationId: 'claude-instructions',
    contentEnvironmentId: environmentId,
    contentPath: PATH,
  });
}

const twoMachines = preview([
  previewEntry({
    resourceKey: 'instruction:claude',
    ref: { kind: 'instruction', slug: 'claude' },
    sourceGroups: [version('aaaaaaaa', 'local'), version('bbbbbbbb', 'box')],
    destinations: ['local', 'box'].map((environmentId) =>
      destination({
        environmentId,
        locationId: 'agents-skills',
        path: '/home/dev/.mango/AGENTS.md',
        outcomes: [
          { winnerContentHash: 'aaaaaaaa', operation: 'create' },
          { winnerContentHash: 'bbbbbbbb', operation: 'create' },
        ],
      })
    ),
  }),
]);

async function openWizard(environments: { id: string; name: string }[]) {
  scenario
    .respondWithJson('GET', '/api/environments', {
      body: environments.map((entry) => ({ ...entry, enabled: true })),
    })
    .respondWithJson('GET', '/api/library/locations', { body: [location()] })
    .respondWithJson('POST', '/api/library/propagate/preview', { body: twoMachines });
  await renderWithRouter(
    <PropagationWizard
      resourceKeys={['instruction:claude']}
      locationIds={['agents-skills']}
      onClose={() => undefined}
    />
  );
  await screen.findByTestId('conflict-step');
}

const BOTH = [
  { id: 'local', name: 'This laptop' },
  { id: 'box', name: 'Build box' },
];
const versionRow = (hash: string) =>
  screen.getByRole('radio', { name: new RegExp(`^${hash}`) }).closest('label') as HTMLElement;

describe('a propagation across two machines', () => {
  it('names the machine of every version, to adopt or to edit', async () => {
    const user = userEvent.setup();
    await openWizard(BOTH);

    expect(versionRow('aaaaaa')).toHaveTextContent('This laptop · claude-instructions');
    expect(versionRow('bbbbbb')).toHaveTextContent('Build box · claude-instructions');

    await user.click(screen.getByTestId('edit-then-adopt'));
    await user.click(screen.getByRole('combobox'));
    expect(await screen.findByRole('option', { name: /^aaaaaa/ })).toHaveTextContent(
      'This laptop · claude-instructions'
    );
    expect(screen.getByRole('option', { name: /^bbbbbb/ })).toHaveTextContent(
      'Build box · claude-instructions'
    );
  });

  it('names the machine of every write under review', async () => {
    const user = userEvent.setup();
    await openWizard(BOTH);
    await user.click(versionRow('aaaaaa'));
    await user.click(screen.getByTestId('continue-button'));
    for (const row of await screen.findAllByTestId('destination-row')) {
      await user.click(within(row).getByRole('checkbox'));
    }
    await user.click(screen.getByTestId('continue-button'));

    await waitFor(() => expect(screen.getAllByTestId('review-row')).toHaveLength(2));
    expect(screen.getAllByTestId('review-row').map((row) => row.textContent)).toEqual([
      expect.stringContaining('This laptop · /home/dev/.mango/AGENTS.md'),
      expect.stringContaining('Build box · /home/dev/.mango/AGENTS.md'),
    ]);
  });
});

describe('a propagation on one machine', () => {
  it('leaves the machine out', async () => {
    await openWizard([BOTH[0]]);

    expect(versionRow('aaaaaa')).not.toHaveTextContent('This laptop');
  });
});

describe('placeLabel', () => {
  it('puts the machine in front only when machines have to be told apart', () => {
    expect(placeLabel(() => 'Build box', 'box', PATH)).toBe(`Build box · ${PATH}`);
    expect(placeLabel(undefined, 'box', PATH)).toBe(PATH);
  });
});
