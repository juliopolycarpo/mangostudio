import { describe, expect, it } from 'bun:test';

import { summarizeLibraryDivergence } from '../../../../src/features/home/lib/library-divergence';
import { LibraryDivergenceCard } from '../../../../src/features/home/widgets/LibraryDivergenceCard';
import { screen } from '../../../support/harness/render';
import { renderWithRouter } from '../../../support/harness/render-with-router';
import { installFetchScenario } from '../../../support/mocks/create-fetch-scenario';
import { fullCoverage, instance, resource } from '../library/fixtures';

const scenario = installFetchScenario();

describe('LibraryDivergenceCard', () => {
  it('describes conflicting copies inside one target during an incomplete scan', async () => {
    const skill = resource({
      instances: [
        instance({ locationId: 'cursor-skills', contentHash: 'user-copy' }),
        instance({ locationId: 'cursor-skills-builtin', contentHash: 'built-in-copy' }),
      ],
      coverage: fullCoverage({
        claude: { unscannedLocationIds: ['claude-skills'] },
        mangostudio: { unscannedLocationIds: ['claude-skills'] },
        cursor: {
          state: 'shadowed',
          effectiveLocationId: 'cursor-skills',
          shadowedLocationIds: ['cursor-skills-builtin'],
        },
      }),
      divergence: 'divergent',
    });
    scenario.respondWithJson('GET', '/api/library/resources?kind=skill', {
      body: { resources: [skill], unreadableEntries: [] },
    });

    await renderWithRouter(<LibraryDivergenceCard environmentId={null} kind="skill" />);

    const description = await screen.findByText(/this skill/);
    expect(description.textContent).toBe('Different copies of this skill in Cursor.');
  });
});

describe('summarizeLibraryDivergence', () => {
  it('leaves out copies the user decided to keep different', () => {
    const differing = resource({
      instances: [
        instance({ locationId: 'agents-skills', contentHash: 'a3f9c1' }),
        instance({ locationId: 'claude-skills', contentHash: '7c21e8' }),
      ],
      coverage: fullCoverage({
        mangostudio: { state: 'present', effectiveLocationId: 'agents-skills' },
        claude: { state: 'present', effectiveLocationId: 'claude-skills' },
      }),
      divergence: 'divergent',
    });

    expect(summarizeLibraryDivergence([differing]).divergentCount).toBe(1);
    expect(summarizeLibraryDivergence([{ ...differing, keptDifferent: true }]).divergentCount).toBe(
      0
    );
  });
});
