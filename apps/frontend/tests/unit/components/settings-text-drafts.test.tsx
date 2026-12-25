/**
 * Text fields on the settings pages that save what is typed: the caret stays, the
 * text survives a failed save and another writer, and leaving the page sends it.
 */

import { describe, expect, it, jest } from 'bun:test';

import { DEFAULT_APP_SETTINGS } from '@mangostudio/shared/app-settings';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';

import { CommitNumberInput } from '../../../src/components/settings/CommitNumberInput';
import { CommitTextInput } from '../../../src/components/settings/CommitTextInput';
import { PromptSettings } from '../../../src/components/settings/PromptSettings';
import { useGlobalSettings } from '../../../src/hooks/use-global-settings';
import { useSavedTextDraft } from '../../../src/hooks/use-saved-text-draft';
import { act, fireEvent, render, screen, waitFor } from '../../support/harness/render';
import { advanceTimersByTimeAsync, useFakeTimers } from '../../support/harness/timers';
import { installFetchScenario } from '../../support/mocks/create-fetch-scenario';

const PROMPT = 'You are a mango.';
const SETTINGS = {
  ...DEFAULT_APP_SETTINGS,
  promptSettings: { ...DEFAULT_APP_SETTINGS.promptSettings, textSystemPrompt: PROMPT },
};

const pageHide = () => act(() => void window.dispatchEvent(new Event('pagehide')));

const pause = (ms: number) =>
  act(async () => {
    await advanceTimersByTimeAsync(ms);
  });

function Field({ saved, save }: { saved: string; save: (text: string) => unknown }) {
  const field = useSavedTextDraft(saved, save);
  return (
    <>
      <textarea aria-label="Prompt" {...field.props} />
      <output>{field.failed ? 'not saved' : 'ok'}</output>
    </>
  );
}

function type(value: string) {
  const field = screen.getByRole('textbox');
  fireEvent.focus(field);
  fireEvent.change(field, { target: { value } });
  return field;
}

describe('useSavedTextDraft', () => {
  it('sends one save per pause, not one per key press', async () => {
    useFakeTimers();
    const save = jest.fn();
    render(<Field saved="" save={save} />);

    for (const value of ['m', 'ma', 'man']) {
      type(value);
      await pause(100);
    }
    expect(save).not.toHaveBeenCalled();
    await pause(300);

    expect(save.mock.calls).toEqual([['man']]);
  });

  it('keeps the typed text when the saved value changes under a focused field', async () => {
    const view = render(<Field saved="old" save={jest.fn()} />);
    type('mine');

    view.rerender(<Field saved="from another tab" save={jest.fn()} />);
    await act(() => Promise.resolve());

    expect(screen.getByRole('textbox')).toHaveValue('mine');
  });

  it('follows the saved value again once the field is left with its text stored', async () => {
    const view = render(<Field saved="old" save={jest.fn()} />);
    const field = type('mine');
    fireEvent.blur(field);
    await act(() => Promise.resolve());

    view.rerender(<Field saved="from another tab" save={jest.fn()} />);

    expect(field).toHaveValue('from another tab');
  });

  it('keeps the text and says so when the save fails, and sends it again on leaving', async () => {
    const save = jest.fn(() => Promise.reject(new Error('offline')));
    render(<Field saved="old" save={save} />);
    const field = type('mine');

    fireEvent.blur(field);
    await act(() => Promise.resolve());

    expect(screen.getByRole('status')).toHaveTextContent('not saved');
    expect(field).toHaveValue('mine');
    fireEvent.focus(field);
    fireEvent.blur(field);
    expect(save).toHaveBeenCalledTimes(2);
    await act(() => Promise.resolve());
  });

  it.each(['unmount', 'pagehide'])(
    'sends text still waiting out the pause on %s',
    async (leave) => {
      const save = jest.fn();
      const view = render(<Field saved="" save={save} />);
      type('half a thought');

      if (leave === 'unmount') view.unmount();
      else pageHide();

      expect(save.mock.calls).toEqual([['half a thought']]);
      await act(() => Promise.resolve());
    }
  );
});

describe('fields that save on blur', () => {
  it.each(['unmount', 'pagehide'])('commit what was typed on %s', (leave) => {
    const saveNumber = jest.fn();
    const saveText = jest.fn();
    const view = render(
      <>
        <CommitNumberInput id="n" value={1} onCommit={saveNumber} />
        <CommitTextInput id="t" value="UTC" problemWith={() => undefined} onCommit={saveText} />
      </>
    );
    fireEvent.change(screen.getByRole('spinbutton'), { target: { value: '7' } });
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Europe/Lisbon' } });

    if (leave === 'unmount') view.unmount();
    else pageHide();

    expect(saveNumber.mock.calls).toEqual([[7]]);
    expect(saveText.mock.calls).toEqual([['Europe/Lisbon']]);
  });
});

function PromptPage() {
  const settings = useGlobalSettings();
  const [shown, setShown] = useState(true);
  return (
    <>
      <button type="button" onClick={() => setShown(false)}>
        leave
      </button>
      {shown && (
        <PromptSettings
          promptSettings={settings.promptSettings}
          onTextSystemPromptSave={settings.saveTextSystemPrompt}
          onImageSystemPromptSave={settings.saveImageSystemPrompt}
          onRuleFilePathSave={settings.saveRuleFilePath}
          onUpdateRuleFile={settings.updateRuleFileSetting}
          onAddCustomRule={settings.addCustomRule}
          onRemoveCustomRule={settings.removeCustomRule}
        />
      )}
    </>
  );
}

describe('system prompt field', () => {
  const scenario = installFetchScenario();

  const writes = () => scenario.fetchMock.mock.calls.filter(([, init]) => init?.method === 'PUT');

  async function renderPrompt() {
    window.localStorage.setItem('mangostudio:locale', 'en');
    scenario.respondWithJson('GET', '/api/settings/app', { body: SETTINGS });
    scenario.respondWithJson('PUT', '/api/settings/app', { body: SETTINGS });
    render(<PromptPage />);
    const field = await screen.findByLabelText<HTMLTextAreaElement>('Default text system prompt');
    await waitFor(() => expect(field).toHaveValue(PROMPT));
    return field;
  }

  it('takes text typed in the middle of the prompt where the caret is', async () => {
    const field = await renderPrompt();

    await userEvent.type(field, 'really ', {
      initialSelectionStart: 8,
      initialSelectionEnd: 8,
    });

    expect(field.value).toBe('You are really a mango.');
    expect(field.selectionStart).toBe(15);
  });

  it('keeps the text and says it was not saved when the hub refuses it', async () => {
    const field = await renderPrompt();
    scenario.respondWithJson('PUT', '/api/settings/app', {
      status: 500,
      body: { error: 'disk full' },
    });

    fireEvent.focus(field);
    fireEvent.change(field, { target: { value: 'A longer prompt' } });
    fireEvent.blur(field);

    expect(await screen.findByText(/your text is still here/i)).toBeInTheDocument();
    expect(field).toHaveValue('A longer prompt');
    expect(screen.queryByText(/was reverted/i)).not.toBeInTheDocument();
  });

  it('is sent with a request that outlives the page when it is reloaded', async () => {
    const field = await renderPrompt();
    fireEvent.change(field, { target: { value: 'typed just before reload' } });
    expect(writes()).toHaveLength(0);

    pageHide();

    await waitFor(() => expect(writes()).toHaveLength(1));
    expect(writes()[0]?.[1]).toMatchObject({ keepalive: true });
    expect(writes()[0]?.[1]?.body).toContain('typed just before reload');
  });
});
