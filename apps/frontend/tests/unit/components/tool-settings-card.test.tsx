/**
 * Unit tests for ToolSettingsRow reconciling a descriptor that changed under
 * it. The settings realtime channel refetches this list on any tool write,
 * including one made in another tab, so the card is handed descriptors it did
 * not ask for.
 */

import { describe, expect, it } from 'bun:test';

import type { ToolSettingsDescriptor } from '@mangostudio/shared/tool-settings';

import { ToolSettingsRow } from '../../../src/features/settings/tools/components/ToolSettingsRow';
import { act, fireEvent, render, screen } from '../../support/harness/render';
import { advanceTimersByTimeAsync, useFakeTimers } from '../../support/harness/timers';
import { installFetchScenario } from '../../support/mocks/create-fetch-scenario';

const TOOL_PATH = '/api/settings/tools/get_current_datetime';

const DESCRIPTOR: ToolSettingsDescriptor = {
  name: 'get_current_datetime',
  title: 'Current date and time',
  description: 'Returns the current date and time.',
  category: 'system',
  enabled: true,
  canDisable: true,
  parameters: { timezone: 'UTC' },
  parameterDescriptors: [
    {
      name: 'timezone',
      label: 'Default timezone',
      type: 'string',
      required: true,
      defaultValue: 'UTC',
    },
  ],
};

function withTimezone(timezone: string): ToolSettingsDescriptor {
  return { ...DESCRIPTOR, parameters: { timezone } };
}

describe('ToolSettingsRow', () => {
  const fetchScenario = installFetchScenario();

  function countToolWrites(): number {
    return fetchScenario.fetchMock.mock.calls.filter((call) => {
      const [input, init] = call as [RequestInfo | URL, RequestInit | undefined];
      const method = input instanceof Request ? input.method : init?.method;
      const url = input instanceof Request ? input.url : String(input);
      return method === 'PUT' && new URL(url, 'http://localhost').pathname === TOOL_PATH;
    }).length;
  }

  it('saves a numeric draft only after blur even when typing pauses beyond autosave', async () => {
    const descriptor: ToolSettingsDescriptor = {
      ...DESCRIPTOR,
      parameters: { timeout: 60 },
      parameterDescriptors: [
        {
          name: 'timeout',
          label: 'Timeout',
          type: 'number',
          required: false,
          defaultValue: 60,
          min: 5,
          max: 600,
        },
      ],
    };
    fetchScenario.respondWithJson('PUT', TOOL_PATH, {
      body: { ...descriptor, parameters: { timeout: 100 } },
    });
    render(<ToolSettingsRow descriptor={descriptor} />);
    useFakeTimers();
    const input = screen.getByRole('spinbutton');
    for (const value of ['', '1', '10', '100']) {
      fireEvent.change(input, { target: { value } });
      await act(async () => {
        await advanceTimersByTimeAsync(400);
      });
      expect(countToolWrites()).toBe(0);
    }
    fireEvent.blur(input);
    await act(async () => {
      await advanceTimersByTimeAsync(400);
    });
    expect(countToolWrites()).toBe(1);
    const call = fetchScenario.fetchMock.mock.calls.find(
      ([input, init]) => (input instanceof Request ? input.method : init?.method) === 'PUT'
    );
    expect(call).toBeDefined();
    if (!call) throw new Error('Expected one tool settings update');
    const [request, init] = call;
    const body =
      request instanceof Request
        ? await request.clone().json()
        : JSON.parse(typeof init?.body === 'string' ? init.body : '');
    expect(body).toEqual({ parameters: { timeout: 100 } });
  });

  it('does not flush an unfinished numeric draft on unmount', async () => {
    const { unmount } = render(
      <ToolSettingsRow
        descriptor={{
          ...DESCRIPTOR,
          parameters: { timeout: 60 },
          parameterDescriptors: [
            {
              name: 'timeout',
              label: 'Timeout',
              type: 'number',
              required: false,
              min: 5,
              max: 600,
            },
          ],
        }}
      />
    );
    useFakeTimers();
    fireEvent.change(screen.getByRole('spinbutton'), { target: { value: '1' } });
    unmount();
    await act(async () => {
      await advanceTimersByTimeAsync(400);
    });
    expect(countToolWrites()).toBe(0);
  });

  it('adopts a remote parameter change instead of saving the stale one back', async () => {
    const { rerender } = render(<ToolSettingsRow descriptor={DESCRIPTOR} />);

    expect(screen.getByDisplayValue('UTC')).toBeInTheDocument();

    useFakeTimers();
    rerender(<ToolSettingsRow descriptor={withTimezone('Europe/Lisbon')} />);

    await act(async () => {
      await advanceTimersByTimeAsync(400);
    });

    expect(screen.getByDisplayValue('Europe/Lisbon')).toBeInTheDocument();
    // Reading the remote value as a local edit would autosave it straight back,
    // which the tab that made the change then sees as a remote change of its
    // own: the two would trade writes for as long as both stay open.
    expect(countToolWrites()).toBe(0);
  });

  it('adopts a new descriptor matching the previously rendered value after a save', async () => {
    fetchScenario.respondWithJson('PUT', TOOL_PATH, { body: withTimezone('Europe/Lisbon') });
    const { rerender } = render(<ToolSettingsRow descriptor={DESCRIPTOR} />);
    useFakeTimers();
    fireEvent.change(screen.getByDisplayValue('UTC'), { target: { value: 'Europe/Lisbon' } });
    await act(async () => {
      await advanceTimersByTimeAsync(400);
    });
    expect(screen.getByDisplayValue('Europe/Lisbon')).toBeInTheDocument();
    expect(countToolWrites()).toBe(1);

    // The response settled before the parent rendered its descriptor. The
    // next snapshot restores UTC, which was also the previous prop value.
    rerender(<ToolSettingsRow descriptor={withTimezone('UTC')} />);
    await act(async () => {
      await advanceTimersByTimeAsync(400);
    });
    expect(screen.getByDisplayValue('UTC')).toBeInTheDocument();
    expect(countToolWrites()).toBe(1);
  });

  it('keeps a local edit when the descriptor changes underneath it', async () => {
    fetchScenario.respondWithJson('PUT', TOOL_PATH, {
      body: withTimezone('America/Sao_Paulo'),
    });

    const { rerender } = render(<ToolSettingsRow descriptor={DESCRIPTOR} />);

    useFakeTimers();
    fireEvent.change(screen.getByDisplayValue('UTC'), {
      target: { value: 'America/Sao_Paulo' },
    });
    rerender(<ToolSettingsRow descriptor={withTimezone('Europe/Lisbon')} />);

    await act(async () => {
      await advanceTimersByTimeAsync(400);
    });

    // The user is mid-edit on this control, so the remote value must not take
    // it — last writer wins, and the last writer here is the one still typing.
    expect(screen.getByDisplayValue('America/Sao_Paulo')).toBeInTheDocument();
    expect(countToolWrites()).toBe(1);
  });

  it('saves only the edited parameter and takes the one another tab changed', async () => {
    const twoParameters = (timezone: string, format: string): ToolSettingsDescriptor => ({
      ...DESCRIPTOR,
      parameters: { timezone, format },
      parameterDescriptors: [
        ...DESCRIPTOR.parameterDescriptors,
        { name: 'format', label: 'Format', type: 'string', required: true, defaultValue: 'iso' },
      ],
    });
    fetchScenario.respondWithJson('PUT', TOOL_PATH, { body: twoParameters('Asia/Tokyo', 'long') });
    const { rerender } = render(<ToolSettingsRow descriptor={twoParameters('UTC', 'iso')} />);
    useFakeTimers();

    fireEvent.change(screen.getByDisplayValue('UTC'), { target: { value: 'Asia/Tokyo' } });
    rerender(<ToolSettingsRow descriptor={twoParameters('UTC', 'long')} />);
    expect(screen.getByDisplayValue('long')).toBeInTheDocument();
    await act(async () => {
      await advanceTimersByTimeAsync(400);
    });

    const put = fetchScenario.fetchMock.mock.calls.find(([, init]) => init?.method === 'PUT');
    expect(JSON.parse(put?.[1]?.body as string)).toEqual({
      parameters: { timezone: 'Asia/Tokyo' },
    });
  });

  describe('when the row unmounts while a write is open', () => {
    /** Holds each PUT open until the test answers it, oldest first. */
    function holdToolWrites() {
      const bodies: unknown[] = [];
      const answers: ((response: Response) => void)[] = [];
      fetchScenario.fetchMock.mockImplementation((_input, init) => {
        // Settings the providers around the row read for themselves.
        if (init?.method !== 'PUT') return Promise.resolve(Response.json({}));
        bodies.push(JSON.parse(typeof init.body === 'string' ? init.body : 'null'));
        return new Promise((resolve) => answers.push(resolve));
      });
      return {
        bodies,
        answerNext: (response: Response) =>
          act(async () => {
            const answer = answers.shift();
            if (!answer) throw new Error('(tool writes): expected an open PUT | received: none');
            answer(response);
            await advanceTimersByTimeAsync(400);
          }),
      };
    }

    function edit(from: string, to: string) {
      fireEvent.change(screen.getByDisplayValue(from), { target: { value: to } });
    }

    const elapseAutosave = () => act(() => advanceTimersByTimeAsync(400));

    it('saves an edit made during a parameter save once that save settles', async () => {
      const { unmount } = render(<ToolSettingsRow descriptor={DESCRIPTOR} />);
      useFakeTimers();
      const writes = holdToolWrites();
      edit('UTC', 'Europe/Lisbon');
      await elapseAutosave();
      edit('Europe/Lisbon', 'Asia/Tokyo');

      unmount();
      await elapseAutosave();
      expect(writes.bodies).toEqual([{ parameters: { timezone: 'Europe/Lisbon' } }]);

      await writes.answerNext(Response.json(withTimezone('Europe/Lisbon')));
      expect(writes.bodies.slice(1)).toEqual([{ parameters: { timezone: 'Asia/Tokyo' } }]);
    });

    it('saves a return to the stored value, which the open save is replacing', async () => {
      const { unmount } = render(<ToolSettingsRow descriptor={DESCRIPTOR} />);
      useFakeTimers();
      const writes = holdToolWrites();
      edit('UTC', 'Europe/Lisbon');
      await elapseAutosave();
      edit('Europe/Lisbon', 'UTC');

      unmount();
      await writes.answerNext(Response.json(withTimezone('Europe/Lisbon')));

      expect(writes.bodies.slice(1)).toEqual([{ parameters: { timezone: 'UTC' } }]);
    });

    it('still saves the edit when the open save fails', async () => {
      const { unmount } = render(<ToolSettingsRow descriptor={DESCRIPTOR} />);
      useFakeTimers();
      const writes = holdToolWrites();
      edit('UTC', 'Europe/Lisbon');
      await elapseAutosave();
      edit('Europe/Lisbon', 'Asia/Tokyo');

      unmount();
      await writes.answerNext(
        Response.json({ error: 'injected failure', code: 'INTERNAL' }, { status: 500 })
      );

      expect(writes.bodies.slice(1)).toEqual([{ parameters: { timezone: 'Asia/Tokyo' } }]);
    });

    it('saves an edit made while the switch was being written', async () => {
      const { unmount } = render(
        <ToolSettingsRow descriptor={{ ...DESCRIPTOR, enabled: false }} />
      );
      useFakeTimers();
      const writes = holdToolWrites();
      fireEvent.click(screen.getByRole('switch'));
      await elapseAutosave();
      edit('UTC', 'Asia/Tokyo');

      unmount();
      await writes.answerNext(Response.json(DESCRIPTOR));

      expect(writes.bodies).toEqual([
        { enabled: true },
        { parameters: { timezone: 'Asia/Tokyo' } },
      ]);
    });

    it('does not repeat a save that already holds the last edit', async () => {
      const { unmount } = render(<ToolSettingsRow descriptor={DESCRIPTOR} />);
      useFakeTimers();
      const writes = holdToolWrites();
      edit('UTC', 'Europe/Lisbon');
      await elapseAutosave();

      unmount();
      await writes.answerNext(Response.json(withTimezone('Europe/Lisbon')));

      expect(writes.bodies).toHaveLength(1);
    });
  });

  it('adopts a remote enablement change', async () => {
    const { rerender } = render(<ToolSettingsRow descriptor={DESCRIPTOR} />);

    expect(screen.getByRole('switch')).toBeChecked();

    useFakeTimers();
    rerender(<ToolSettingsRow descriptor={{ ...DESCRIPTOR, enabled: false }} />);

    await act(async () => {
      await advanceTimersByTimeAsync(400);
    });

    expect(screen.getByRole('switch')).not.toBeChecked();
    expect(countToolWrites()).toBe(0);
  });
});
