/**
 * Unit tests for SkillsSettingsPage component.
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import {
  DEFAULT_APP_SETTINGS,
  DEFAULT_LIBRARY_LOCATION_SETTINGS,
} from '@mangostudio/shared/app-settings';
import { DEFAULT_PROFILE_ID } from '@mangostudio/shared/profiles';
import { withLibraryLocations } from '@mangostudio/shared/test-utils';
import userEvent from '@testing-library/user-event';

import { SkillsSettingsPage } from '../../../src/features/settings/skills/components/SkillsSettingsPage';
import { render, screen, waitFor } from '../../support/harness/render';
import { createFetchScenario } from '../../support/mocks/create-fetch-scenario';

const SKILLS_RESPONSE = {
  skills: [
    {
      key: 'mango:pdf-tools',
      slug: 'pdf-tools',
      name: 'pdf-tools',
      description: 'Work with PDF files',
      source: 'mango',
      path: '/home/user/.mango/skills/pdf-tools',
      valid: true,
      enabled: true,
      shadowed: false,
    },
    {
      key: 'claude:pdf-tools',
      slug: 'pdf-tools',
      name: 'pdf-tools',
      description: 'Claude copy of the same skill',
      source: 'claude',
      path: '/home/user/.claude/skills/pdf-tools',
      valid: true,
      enabled: true,
      shadowed: true,
    },
    {
      key: 'mango:broken',
      slug: 'broken',
      name: 'broken',
      description: '',
      source: 'mango',
      path: '/home/user/.mango/skills/broken',
      valid: false,
      enabled: true,
      shadowed: false,
      error: 'SKILL.md not found in the skill directory.',
    },
  ],
  sources: {
    agents: { enabled: false, path: '/home/user/.agents/skills', exists: false },
    claude: { enabled: true, path: '/home/user/.claude/skills', exists: true },
  },
};

describe('SkillsSettingsPage', () => {
  const fetchScenario = createFetchScenario();

  beforeEach(() => {
    fetchScenario.install();
  });

  afterEach(() => {
    fetchScenario.restore();
  });

  it('shows loading state', () => {
    render(<SkillsSettingsPage />);
    expect(screen.getByText(/loading/i)).toBeInTheDocument();
  });

  it('shows error state with retry button', async () => {
    fetchScenario.respondWithJson('GET', '/api/skills', {
      status: 500,
      body: { error: 'Failed to load skills' },
    });

    render(<SkillsSettingsPage />);

    const retryButton = await screen.findByText(/retry/i);
    expect(retryButton).toBeInTheDocument();
  });

  it('renders source toggles and skill cards with badges', async () => {
    fetchScenario.respondWithJson('GET', '/api/skills', { body: SKILLS_RESPONSE });

    render(<SkillsSettingsPage />);

    await screen.findAllByText('pdf-tools');
    expect(screen.getByText('Skill sources')).toBeInTheDocument();
    expect(screen.getByText('/home/user/.agents/skills')).toBeInTheDocument();
    expect(screen.getByText(/directory not found/i)).toBeInTheDocument();

    expect(screen.getAllByText('pdf-tools')).toHaveLength(2);
    expect(screen.getByText('Shadowed')).toBeInTheDocument();
    // The reason is on the page, once, not only in a tooltip a touch screen never shows.
    expect(
      screen.getByText(
        'Skills marked “Shadowed” share a name with a skill from a higher-priority source, so those copies are inactive.'
      )
    ).toBeInTheDocument();
    expect(screen.getByText('Shadowed')).toHaveAttribute(
      'title',
      'A higher-priority source provides a skill with the same name, so this copy is inactive.'
    );
    // The list is a titled section of its own, not a headless second card.
    expect(screen.getByRole('heading', { name: 'Installed skills' })).toBeInTheDocument();
    expect(screen.getByText('Invalid')).toBeInTheDocument();
    expect(screen.getByText('SKILL.md not found in the skill directory.')).toBeInTheDocument();
  });

  it('locks a skill with unverified precedence and explains the failed scan', async () => {
    fetchScenario.respondWithJson('GET', '/api/skills', {
      body: {
        ...SKILLS_RESPONSE,
        skills: [{ ...SKILLS_RESPONSE.skills[1], shadowed: false, precedenceUnverified: true }],
      },
    });

    render(<SkillsSettingsPage />);

    const toggle = await screen.findByRole('switch', { name: 'pdf-tools' });
    expect(toggle).toBeDisabled();
    expect(toggle).toHaveAccessibleDescription(
      'This copy is unavailable until a higher-priority skill location can be scanned.'
    );
    expect(screen.queryByText('Shadowed')).not.toBeInTheDocument();
  });

  it('shows the empty state when no skills are discovered', async () => {
    fetchScenario.respondWithJson('GET', '/api/skills', {
      body: { skills: [], sources: SKILLS_RESPONSE.sources },
    });

    render(<SkillsSettingsPage />);

    expect(await screen.findByText(/no skills installed/i)).toBeInTheDocument();
  });

  it('calls PUT endpoint when toggling a skill', async () => {
    const user = userEvent.setup();

    fetchScenario.respondWithJson('GET', '/api/skills', { body: SKILLS_RESPONSE });
    fetchScenario.respondWithJson('PUT', '/api/skills/mango:pdf-tools', {
      body: { ...SKILLS_RESPONSE.skills[0], enabled: false },
    });
    fetchScenario.respondWithJson('PUT', '/api/skills/mango%3Apdf-tools', {
      body: { ...SKILLS_RESPONSE.skills[0], enabled: false },
    });

    render(<SkillsSettingsPage />);

    await screen.findAllByText('pdf-tools');
    // Two cards share the name (mango winner + shadowed claude copy); the
    // mango copy renders first because the API sorts by key.
    const [checkbox] = screen.getAllByLabelText('pdf-tools', { selector: 'input' });
    await user.click(checkbox);

    await waitFor(() => {
      const putCalls = fetchScenario.fetchMock.mock.calls.filter((call: unknown[]) => {
        const input = call[0];
        const init = call[1] as RequestInit | undefined;
        const method = input instanceof Request ? input.method : init?.method;
        const url = input instanceof Request ? input.url : String(input);
        const pathname = decodeURIComponent(new URL(url, 'http://localhost').pathname);
        return method === 'PUT' && pathname === '/api/skills/mango:pdf-tools';
      });
      expect(putCalls.length).toBeGreaterThanOrEqual(1);
    });
  });

  it('writes source toggles through the app-settings endpoint', async () => {
    const user = userEvent.setup();

    fetchScenario.respondWithJson('GET', '/api/skills', { body: SKILLS_RESPONSE });
    fetchScenario.respondWithJson('GET', '/api/settings/app', { body: DEFAULT_APP_SETTINGS });
    fetchScenario.respondWithJson('PUT', '/api/settings/app', {
      body: withLibraryLocations(DEFAULT_APP_SETTINGS, DEFAULT_PROFILE_ID, {
        ...DEFAULT_LIBRARY_LOCATION_SETTINGS,
        home: {
          ...DEFAULT_LIBRARY_LOCATION_SETTINGS.home,
          'agents-skills': true,
          'claude-skills': true,
        },
      }),
    });

    render(<SkillsSettingsPage />);

    await screen.findAllByText('pdf-tools');
    const agentsToggle = screen.getByLabelText('Agents', { selector: 'input' });
    await user.click(agentsToggle);

    await waitFor(() => {
      const putCalls = fetchScenario.fetchMock.mock.calls.filter((call: unknown[]) => {
        const input = call[0];
        const init = call[1] as RequestInit | undefined;
        const method = input instanceof Request ? input.method : init?.method;
        const url = input instanceof Request ? input.url : String(input);
        return (
          method === 'PUT' && new URL(url, 'http://localhost').pathname === '/api/settings/app'
        );
      });
      expect(putCalls.length).toBeGreaterThanOrEqual(1);
    });
  });

  it('never writes a source toggle over placeholder library defaults while detecting', async () => {
    const user = userEvent.setup();
    fetchScenario.respondWithJson('GET', '/api/skills', { body: SKILLS_RESPONSE });
    // The hub has not detected its agent CLIs yet, and still has not on refetch.
    fetchScenario.respondWithJson('GET', '/api/settings/app', {
      body: { ...DEFAULT_APP_SETTINGS, libraryLocationDefaultsPending: true },
    });

    render(<SkillsSettingsPage />);

    await screen.findAllByText('pdf-tools');
    const agentsToggle = screen.getByLabelText('Agents', { selector: 'input' });
    await user.click(agentsToggle);

    const requestsTo = (method: string) =>
      fetchScenario.fetchMock.mock.calls.filter((call: unknown[]) => {
        const init = call[1] as RequestInit | undefined;
        return (
          (init?.method ?? 'GET') === method &&
          new URL(String(call[0]), 'http://localhost').pathname === '/api/settings/app'
        );
      });
    await waitFor(() => expect(requestsTo('GET').length).toBeGreaterThanOrEqual(1));
    // The toggle re-enables once the refused write settles.
    await waitFor(() => expect(agentsToggle).not.toBeDisabled());
    expect(
      requestsTo('PUT').length,
      'expected PUT /api/settings/app while detecting: 0 | received: a write carrying the placeholder locations'
    ).toBe(0);
  });

  it('forces a library rescan from the visible refresh control', async () => {
    const user = userEvent.setup();
    fetchScenario.respondWithJson('GET', '/api/skills', { body: SKILLS_RESPONSE });
    fetchScenario.respondWithJson('POST', '/api/library/rescan', {
      body: { resources: [], unreadableEntries: [] },
    });

    render(<SkillsSettingsPage />);

    await screen.findAllByText('pdf-tools');
    await user.click(screen.getByRole('button', { name: 'Refresh library' }));

    await waitFor(() => {
      const postCalls = fetchScenario.fetchMock.mock.calls.filter((call: unknown[]) => {
        const input = call[0];
        const init = call[1] as RequestInit | undefined;
        const method = input instanceof Request ? input.method : init?.method;
        const url = input instanceof Request ? input.url : String(input);
        return (
          method === 'POST' && new URL(url, 'http://localhost').pathname === '/api/library/rescan'
        );
      });
      expect(postCalls.length).toBeGreaterThanOrEqual(1);
    });
  });
});
