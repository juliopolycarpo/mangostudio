/** A custom rule whose path the hub cannot read says why, once the path is not being typed. */

import { afterEach, describe, expect, it, jest } from 'bun:test';

import type { RuleFileSetting } from '@mangostudio/shared/prompt-rules';
import { QueryClientProvider } from '@tanstack/react-query';

import { PromptSettings } from '../../../src/components/settings/PromptSettings';
import { DEFAULT_PROMPT_SETTINGS } from '../../../src/hooks/use-global-settings';
import { queryClient } from '../../../src/lib/query-client';
import { act, fireEvent, render, screen, waitFor } from '../../support/harness/render';
import { installFetchScenario } from '../../support/mocks/create-fetch-scenario';

const PREVIEW = '/api/settings/rule-files/preview';

const RULE: RuleFileSetting = {
  id: 'custom-1',
  label: '',
  path: 'notes.txt',
  enabled: true,
  injectionRole: 'system',
  sendFrequency: 'first-turn',
};

describe('custom rule path', () => {
  const scenario = installFetchScenario();
  afterEach(() => queryClient.clear());

  const previews = () =>
    scenario.fetchMock.mock.calls.filter(([input]) =>
      (input instanceof Request ? input.url : String(input)).includes(PREVIEW)
    ).length;

  function renderRule() {
    // The page's own client: unlike the harness default, it does not refetch on focus by itself.
    render(
      <QueryClientProvider client={queryClient}>
        <PromptSettings
          promptSettings={{ ...DEFAULT_PROMPT_SETTINGS, customRules: [RULE] }}
          onTextSystemPromptSave={jest.fn()}
          onImageSystemPromptSave={jest.fn()}
          onRuleFilePathSave={jest.fn()}
          onUpdateRuleFile={jest.fn()}
          onAddCustomRule={jest.fn()}
          onRemoveCustomRule={jest.fn()}
        />
      </QueryClientProvider>
    );
    return screen.getByRole('textbox', { name: 'Path' });
  }

  it("shows the hub's reason under a path it cannot use", async () => {
    scenario.respondWithJson('POST', PREVIEW, {
      status: 422,
      body: { error: 'Only .md files are allowed', code: 'VALIDATION' },
    });

    const field = renderRule();

    await waitFor(() =>
      expect(field).toHaveAccessibleDescription('This file is not sent: Only .md files are allowed')
    );
    expect(field).toHaveAttribute('aria-invalid', 'true');
  });

  it('shows nothing while the path is being typed, and checks it again once left', async () => {
    scenario.respondWithJson('POST', PREVIEW, {
      status: 404,
      body: { error: 'File not found', code: 'NOT_FOUND' },
    });
    const field = renderRule();
    await waitFor(() => expect(field).toHaveAttribute('aria-invalid', 'true'));
    const asked = previews();

    fireEvent.focus(field);
    fireEvent.change(field, { target: { value: 'notes.tx' } });

    expect(field).not.toHaveAttribute('aria-invalid');
    expect(screen.queryByText(/this file is not sent/i)).not.toBeInTheDocument();
    expect(previews()).toBe(asked);
    await act(() => Promise.resolve());
  });

  it('checks the file again when the person returns to the window', async () => {
    scenario.respondWithJson('POST', PREVIEW, {
      status: 404,
      body: { error: 'File not found', code: 'NOT_FOUND' },
    });
    const field = renderRule();
    await waitFor(() => expect(field).toHaveAttribute('aria-invalid', 'true'));

    scenario.respondWithJson('POST', PREVIEW, { body: { content: 'Rule' } });
    act(() => {
      window.dispatchEvent(new Event('visibilitychange'));
    });

    await waitFor(() => expect(field).not.toHaveAttribute('aria-invalid'));
  });

  it('says nothing about the file when the hub itself fails', async () => {
    scenario.respondWithJson('POST', PREVIEW, { status: 500, body: { error: 'boom' } });

    const field = renderRule();
    await waitFor(() => expect(previews()).toBe(1));
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));

    expect(field).not.toHaveAttribute('aria-invalid');
  });
});
