import { describe, expect, it, jest, mock } from 'bun:test';

import { DEFAULT_GIT_SETTINGS } from '@mangostudio/shared/app-settings';
import { COMMIT_MESSAGE_MAX_DIFF_KB_MIN } from '@mangostudio/shared/git';
import { act, fireEvent, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { render } from '../../support/harness/render';
import { chooseOption } from '../../support/harness/select';

void mock.module('@/hooks/use-model-catalog', () => ({
  catalogKeys: { all: ['model-catalog'] },
  useModelCatalog: () => ({
    catalog: {
      textModels: [
        {
          modelId: 'fast-model',
          resourceName: 'fast-model',
          displayName: 'Fast Model',
          supportedActions: ['generateContent'],
        },
      ],
    },
  }),
}));

// Below the mock, never as a static import: those are evaluated first and the
// page would bind the real model catalog.
const { GitSettingsPage } = await import('@/features/settings/git');

describe('GitSettingsPage', () => {
  it('updates commit signing and sign-off preferences', async () => {
    const user = userEvent.setup();
    const setSignCommits = jest.fn();
    const setSignOff = jest.fn();
    const setPreferredCommitMessageModel = jest.fn();
    const saveCommitMessageSystemPrompt = jest.fn();
    const resetCommitMessageSystemPrompt = jest.fn();
    const setCommitMessageMaxDiffKb = jest.fn();

    render(
      <GitSettingsPage
        settings={{ ...DEFAULT_GIT_SETTINGS, signCommits: false, signOff: true }}
        setSignCommits={setSignCommits}
        setSignOff={setSignOff}
        setPreferredCommitMessageModel={setPreferredCommitMessageModel}
        saveCommitMessageSystemPrompt={saveCommitMessageSystemPrompt}
        resetCommitMessageSystemPrompt={resetCommitMessageSystemPrompt}
        setCommitMessageMaxDiffKb={setCommitMessageMaxDiffKb}
      />
    );

    expect(screen.getByText('Uses your Git config signing key — GPG or SSH.')).toBeInTheDocument();
    await user.click(screen.getByRole('switch', { name: 'Sign commits' }));
    await user.click(screen.getByRole('switch', { name: 'Add a Signed-off-by trailer' }));

    expect(setSignCommits).toHaveBeenCalledWith(true);
    expect(setSignOff).toHaveBeenCalledWith(false);

    await chooseOption('Preferred model', 'Fast Model');
    expect(setPreferredCommitMessageModel).toHaveBeenCalledWith('fast-model');

    const prompt = screen.getByRole('textbox', { name: 'System prompt' });
    fireEvent.change(prompt, { target: { value: 'Custom prompt' } });
    fireEvent.blur(prompt);
    expect(saveCommitMessageSystemPrompt).toHaveBeenLastCalledWith('Custom prompt');

    const maxDiff = screen.getByRole('spinbutton', { name: 'Maximum diff size' });
    fireEvent.change(maxDiff, { target: { value: '200' } });
    fireEvent.blur(maxDiff);
    expect(setCommitMessageMaxDiffKb).toHaveBeenLastCalledWith(200);

    await user.click(screen.getByRole('button', { name: 'Reset to default' }));
    expect(resetCommitMessageSystemPrompt).toHaveBeenCalledTimes(1);
  });

  it('keeps the diff budget editable while typing and clamps it on blur', () => {
    const setCommitMessageMaxDiffKb = jest.fn();

    render(
      <GitSettingsPage
        settings={DEFAULT_GIT_SETTINGS}
        setSignCommits={jest.fn()}
        setSignOff={jest.fn()}
        setPreferredCommitMessageModel={jest.fn()}
        saveCommitMessageSystemPrompt={jest.fn()}
        resetCommitMessageSystemPrompt={jest.fn()}
        setCommitMessageMaxDiffKb={setCommitMessageMaxDiffKb}
      />
    );

    // "2" is below the minimum but is a valid prefix of "256"; clamping it mid-edit would
    // rewrite the field and make larger values impossible to type.
    const maxDiff = screen.getByRole('spinbutton', { name: 'Maximum diff size' });
    fireEvent.change(maxDiff, { target: { value: '2' } });
    expect(maxDiff).toHaveValue(2);
    expect(setCommitMessageMaxDiffKb).not.toHaveBeenCalled();

    fireEvent.change(maxDiff, { target: { value: '256' } });
    fireEvent.blur(maxDiff);
    expect(setCommitMessageMaxDiffKb).toHaveBeenLastCalledWith(256);

    fireEvent.change(maxDiff, { target: { value: '' } });
    fireEvent.blur(maxDiff);
    expect(maxDiff).toHaveValue(DEFAULT_GIT_SETTINGS.commitMessage.maxDiffKb);
    // Restoring the saved value is not a change to save.
    expect(setCommitMessageMaxDiffKb).toHaveBeenCalledTimes(1);

    fireEvent.change(maxDiff, { target: { value: '1' } });
    fireEvent.blur(maxDiff);
    expect(setCommitMessageMaxDiffKb).toHaveBeenLastCalledWith(COMMIT_MESSAGE_MAX_DIFF_KB_MIN);
  });

  it('allows replacing the full prompt and restores the default for blank input', async () => {
    const saveCommitMessageSystemPrompt = jest.fn();

    render(
      <GitSettingsPage
        settings={DEFAULT_GIT_SETTINGS}
        setSignCommits={jest.fn()}
        setSignOff={jest.fn()}
        setPreferredCommitMessageModel={jest.fn()}
        saveCommitMessageSystemPrompt={saveCommitMessageSystemPrompt}
        resetCommitMessageSystemPrompt={jest.fn()}
        setCommitMessageMaxDiffKb={jest.fn()}
      />
    );

    const prompt = screen.getByRole('textbox', { name: 'System prompt' });
    fireEvent.focus(prompt);
    fireEvent.change(prompt, { target: { value: '' } });
    expect(prompt).toHaveValue('');
    fireEvent.blur(prompt);
    await act(() => Promise.resolve());

    expect(prompt).toHaveValue(DEFAULT_GIT_SETTINGS.commitMessage.systemPrompt);
    expect(saveCommitMessageSystemPrompt).toHaveBeenLastCalledWith(
      DEFAULT_GIT_SETTINGS.commitMessage.systemPrompt
    );
  });
});
