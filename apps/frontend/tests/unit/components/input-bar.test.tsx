import { describe, expect, it, jest } from 'bun:test';

import type { ExternalAgentDescriptor } from '@mangostudio/shared/external-agents';
import { NO_EXTERNAL_AGENT_CAPABILITIES } from '@mangostudio/shared/external-agents';
import { en } from '@mangostudio/shared/i18n';
import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { InputBar } from '../../../src/features/chat/components/InputBar';
import { requestComposerFocus } from '../../../src/features/chat/lib/composer-draft-store';
import { externalAgentDescriptor } from '../../support/fixtures/external-agent-descriptor';
import { render } from '../../support/harness/render';
import { createFetchScenario } from '../../support/mocks/create-fetch-scenario';

function renderInputBar(overrides: Partial<React.ComponentProps<typeof InputBar>> = {}) {
  const props: React.ComponentProps<typeof InputBar> = {
    onSubmit: jest.fn(),
    ...overrides,
  };
  const result = render(<InputBar {...props} />);
  return { ...result, props };
}

describe('InputBar — chat-only composer', () => {
  /**
   * The status-line props ride to `ComposerChipRow` through a rest spread now,
   * and a spread keeps a key whose value is `undefined` — where a destructuring
   * default would have replaced it. Both of these are dereferenced downstream,
   * so a caller handing over an unsettled query used to be a crash waiting to
   * happen rather than an empty chip.
   */
  it('survives status-line props handed over as explicit undefined', () => {
    renderInputBar({
      agents: undefined,
      activeModels: undefined,
      onSelectedAgentIdChange: jest.fn(),
    });

    expect(screen.getByTestId('composer')).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Select agent' })).toBeInTheDocument();
  });

  // The chip row is the only thing that decides this: `ThinkingToggle` used to
  // re-check a `visible` prop its one caller had already gated on, so the state
  // this asserts was unreachable from inside the toggle.
  it('offers no thinking chip when the active model has no reasoning to configure', () => {
    const { unmount } = renderInputBar({
      thinking: null,
    });

    expect(screen.queryByRole('button', { name: 'Reasoning' })).toBeNull();
    unmount();

    renderInputBar({
      thinking: {
        enabled: false,
        effort: 'medium',
        efforts: ['low', 'medium', 'high'],
        enabledSetByAgent: false,
        effortSetByAgent: false,
        onToggle: jest.fn(),
        onEffortChange: jest.fn(),
      },
    });

    expect(screen.getByRole('button', { name: 'Reasoning' })).toBeInTheDocument();
  });

  const agents = [
    {
      id: 'default',
      name: 'Default',
      description: '',
      kind: 'builtin',
      role: 'primary',
      source: { type: 'builtin' },
      systemPrompt: '',
      toolNames: [],
      toolsEnabled: false,
      subagentIds: [],
      metadata: {},
    },
  ] as const;

  it('shows the agent selector only when onSelectedAgentIdChange is provided', () => {
    const { unmount } = renderInputBar({
      selectedAgentId: 'default',
      agents,
    });

    expect(screen.queryByRole('combobox', { name: 'Select agent' })).toBeNull();
    unmount();

    renderInputBar({
      selectedAgentId: 'default',
      agents,
      onSelectedAgentIdChange: jest.fn(),
    });

    // The chip is a button-and-listbox now, so its value is the text it shows
    // rather than a form value.
    expect(screen.getByRole('combobox', { name: 'Select agent' })).toHaveTextContent('Default');
  });

  // The first prompt settles who runs the chat; from then on the chip is a
  // fact, and switching lives in the header as "continue in a new chat". A fact
  // is not a control: no combobox, no chevron promising a menu that cannot open,
  // and no disabled-looking half-opacity chip that fails its own contrast.
  it('turns the agent chip into a plain statement once the chat has turns, and says why', () => {
    renderInputBar({
      selectedAgentId: 'default',
      agents,
      onSelectedAgentIdChange: jest.fn(),
      hasTurns: true,
    });

    expect(screen.queryByRole('combobox', { name: 'Select agent' })).toBeNull();

    const chip = screen.getByTitle(/Locked after the first turn/);
    expect(chip).toHaveTextContent('agent:');
    expect(chip).toHaveTextContent('Default');
    expect(chip.querySelector('svg')).toBeNull();
    expect(chip.className).not.toContain('opacity-50');
    // The sentence is also text, because a tooltip on a plain element is not
    // announced and does not exist on touch.
    expect(chip.querySelector('.sr-only')).toHaveTextContent(/Locked after the first turn/);
  });

  it('names the locked agent from the whole listing, not only the selectable ones', () => {
    renderInputBar({
      selectedAgentId: 'explore',
      agents: [{ ...agents[0], id: 'explore', name: 'Reviewer', role: 'subagent' }],
      onSelectedAgentIdChange: jest.fn(),
      hasTurns: true,
    });

    expect(screen.getByTitle(/Locked after the first turn/)).toHaveTextContent('Reviewer');
  });

  // The env and dir chips moved to the header — the composer's status line
  // must not offer either, whatever workdir the chat carries.
  it('offers no environment or workdir control', () => {
    renderInputBar({ workdir: '/srv/projects/mangostudio' });

    expect(screen.queryByRole('combobox', { name: 'Select execution environment' })).toBeNull();
    expect(
      screen.queryByRole('button', { name: 'Change working directory: mangostudio' })
    ).toBeNull();
  });

  it('does not render a reference image upload button', () => {
    renderInputBar();

    expect(screen.queryByTitle('Add a reference image')).toBeNull();
  });

  it('renders the Create images tool intent button', () => {
    renderInputBar({ onImageToolIntentChange: jest.fn() });

    expect(screen.getByRole('button', { name: 'Create images' })).toBeInTheDocument();
  });

  it('calls onSubmit with the prompt text on submit', async () => {
    const user = userEvent.setup();
    const onSubmit = jest.fn();
    renderInputBar({ onSubmit });

    await user.type(screen.getByRole('textbox'), 'hello world');
    await user.click(screen.getByRole('button', { name: 'Send' }));

    expect(onSubmit).toHaveBeenCalledWith('hello world', undefined);
  });

  it('renders a Stop button instead of Send when generating', () => {
    renderInputBar({ isGenerating: true });

    expect(screen.getByRole('button', { name: 'Stop' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Send' })).toBeNull();
  });

  it('toggles the Create images button active state', async () => {
    const user = userEvent.setup();
    const onImageToolIntentChange = jest.fn();
    renderInputBar({ imageToolIntent: false, onImageToolIntentChange });

    await user.click(screen.getByRole('button', { name: 'Create images' }));

    expect(onImageToolIntentChange).toHaveBeenCalledWith(true);
  });

  it('disables submit when prompt is empty', () => {
    renderInputBar();

    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
  });

  it('disables submit when submitDisabled is true', async () => {
    const user = userEvent.setup();
    renderInputBar({ submitDisabled: true });

    await user.type(screen.getByRole('textbox'), 'hello');

    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
  });
});

/**
 * The footer says a vendor CLI controls its own tools and permissions, so the
 * controls that steer MangoStudio's tools are not offered on its turns.
 */
describe('InputBar — tools that belong to MangoStudio', () => {
  const EXTERNAL_RUNNER = { kind: 'external', targetId: 'codex' } as const;

  it('offers the capability inspector and the image toggle to a MangoStudio runner', () => {
    renderInputBar({
      runner: { kind: 'mangostudio', agentId: 'default' },
      onImageToolIntentChange: jest.fn(),
    });

    expect(screen.getByRole('button', { name: 'Capabilities' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Create images' })).toBeInTheDocument();
  });

  it('offers neither to an external runner, and keeps the MCP menu', () => {
    renderInputBar({ runner: EXTERNAL_RUNNER, onImageToolIntentChange: jest.fn() });

    expect(screen.queryByRole('button', { name: 'Capabilities' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Create images' })).toBeNull();
    expect(screen.getByRole('button', { name: /MCP/i })).toBeInTheDocument();
  });

  it('drops an image intent left on in the chat the person came from', () => {
    const onImageToolIntentChange = jest.fn();
    renderInputBar({
      runner: EXTERNAL_RUNNER,
      imageToolIntent: true,
      onImageToolIntentChange,
    });

    expect(onImageToolIntentChange).toHaveBeenCalledWith(false);
  });

  it('leaves the intent alone on a MangoStudio runner', () => {
    const onImageToolIntentChange = jest.fn();
    renderInputBar({
      runner: { kind: 'mangostudio', agentId: 'default' },
      imageToolIntent: true,
      onImageToolIntentChange,
    });

    expect(onImageToolIntentChange).not.toHaveBeenCalled();
  });
});

/**
 * A persisted external runner outlives the conditions that made it selectable.
 * The composer has to notice, because the descriptor is the only thing that
 * knows and nothing else in here reads it.
 */
describe('InputBar — an external runner that cannot host a turn', () => {
  const EXTERNAL_RUNNER = { kind: 'external', targetId: 'codex' } as const;

  it('blocks the composer while discovery has not answered yet', () => {
    renderInputBar({ runner: EXTERNAL_RUNNER, externalDescriptor: undefined });

    expect(screen.getByRole('textbox')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
    expect(screen.getByRole('status')).toHaveTextContent(/cannot run here right now/i);
  });

  it('names the reason a discovered agent cannot run', () => {
    renderInputBar({
      runner: EXTERNAL_RUNNER,
      externalDescriptor: externalAgentDescriptor({
        installed: false,
        unavailableReason: 'not-installed',
      }),
    });

    expect(screen.getByRole('status')).toHaveTextContent(/not installed on this machine/i);
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
  });

  it('blocks a runner whose agent has signed out since it was chosen', () => {
    renderInputBar({
      runner: EXTERNAL_RUNNER,
      externalDescriptor: externalAgentDescriptor({ authState: 'signed-out' }),
    });

    expect(screen.getByRole('textbox')).toBeDisabled();
  });

  // A cold page asks for focus before discovery has answered, when a disabled box cannot take it.
  it('takes the focus it was asked for once it can, from where it was asked', () => {
    const row = document.body.appendChild(document.createElement('button'));
    row.focus();
    const { rerender, props } = renderInputBar({
      runner: EXTERNAL_RUNNER,
      externalDescriptor: undefined,
    });
    act(() => requestComposerFocus());

    rerender(<InputBar {...props} externalDescriptor={externalAgentDescriptor()} />);

    const focused = document.activeElement?.tagName;
    expect(focused, `expected focus: TEXTAREA | received: ${focused}`).toBe('TEXTAREA');
    row.remove();
  });

  it('leaves the composer alone when the agent can host a turn', async () => {
    const user = userEvent.setup();
    const { props } = renderInputBar({
      runner: EXTERNAL_RUNNER,
      externalDescriptor: externalAgentDescriptor(),
    });

    await user.type(screen.getByRole('textbox'), 'hello');
    await user.click(screen.getByRole('button', { name: 'Send' }));

    expect(screen.queryByRole('status')).toBeNull();
    expect(props.onSubmit).toHaveBeenCalledWith('hello', undefined);
  });

  it('leaves a MangoStudio runner alone whatever discovery says', () => {
    renderInputBar({ runner: { kind: 'mangostudio', agentId: 'default' } });

    expect(screen.getByRole('textbox')).not.toBeDisabled();
    expect(screen.queryByRole('status')).toBeNull();
  });
});

/**
 * Codex only. The composer's default while generating — text kept for later, one
 * Stop button — must hold for every other runner; only a session whose adapter
 * capabilities say `steering: true` gets the affordance at all.
 */
describe('InputBar — mid-turn steering', () => {
  const EXTERNAL_RUNNER = { kind: 'external', targetId: 'codex' } as const;

  function steerableDescriptor(): ExternalAgentDescriptor {
    return externalAgentDescriptor({
      capabilities: { ...NO_EXTERNAL_AGENT_CAPABILITIES, steering: true },
    });
  }

  it('keeps the input enabled and offers a distinct Steer button while a steerable turn runs', () => {
    renderInputBar({
      runner: EXTERNAL_RUNNER,
      externalDescriptor: steerableDescriptor(),
      isGenerating: true,
      disabled: true,
    });

    expect(screen.getByRole('textbox')).not.toBeDisabled();
    expect(screen.getByRole('button', { name: 'Steer' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Stop' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Send' })).toBeNull();
  });

  it('draws Steer as a secondary button, so it is never read as the product Send', () => {
    renderInputBar({
      runner: EXTERNAL_RUNNER,
      externalDescriptor: steerableDescriptor(),
      isGenerating: true,
      disabled: true,
    });

    const steer = screen.getByRole('button', { name: 'Steer' });
    expect(steer.className).toContain('bg-control');
    expect(steer.className).not.toContain('bg-accent');
    expect(steer.getAttribute('style')).toBeNull();
  });

  it('offers only Stop while generating on an adapter that cannot steer', () => {
    renderInputBar({
      runner: EXTERNAL_RUNNER,
      externalDescriptor: {
        ...steerableDescriptor(),
        capabilities: NO_EXTERNAL_AGENT_CAPABILITIES,
      },
      isGenerating: true,
      disabled: true,
    });

    expect(screen.getByRole('textbox')).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'Steer' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Stop' })).toBeInTheDocument();
  });

  it('posts a steer and clears the composer', async () => {
    const scenario = createFetchScenario();
    scenario
      .respondWithJson('POST', '/api/chats/chat-1/external-agent/steer', {
        body: { accepted: true },
      })
      .install();

    try {
      const user = userEvent.setup();
      renderInputBar({
        chatId: 'chat-1',
        runner: EXTERNAL_RUNNER,
        externalDescriptor: steerableDescriptor(),
        isGenerating: true,
        disabled: true,
      });

      await user.type(screen.getByRole('textbox'), 'actually use the existing helper');
      await user.click(screen.getByRole('button', { name: 'Steer' }));

      // Clearing the input is downstream of the POST resolving, so it already
      // proves the request reached this scenario's one registered route; this
      // also pins the body it carried.
      await waitFor(() => expect(screen.getByRole('textbox')).toHaveValue(''));
      expect(scenario.fetchMock).toHaveBeenCalledTimes(1);
      const [, init] = scenario.fetchMock.mock.calls[0] as [unknown, RequestInit | undefined];
      // eslint-disable-next-line @typescript-eslint/no-base-to-string -- The fixture expects the request body to contain serialized JSON.
      expect(JSON.parse(String(init?.body))).toEqual({
        clientMessageId: expect.any(String),
        text: 'actually use the existing helper',
      });
    } finally {
      scenario.restore();
    }
  });

  it('makes the composer read-only while a steer is in flight, so a later edit cannot be lost', async () => {
    const originalFetch = globalThis.fetch;
    const deferred = Promise.withResolvers<Response>();
    globalThis.fetch = jest.fn(() => deferred.promise) as unknown as typeof fetch;

    try {
      const user = userEvent.setup();
      renderInputBar({
        chatId: 'chat-1',
        runner: EXTERNAL_RUNNER,
        externalDescriptor: steerableDescriptor(),
        isGenerating: true,
        disabled: true,
      });

      const box = screen.getByRole('textbox');
      await user.type(box, 'first correction');
      await user.click(screen.getByRole('button', { name: 'Steer' }));

      // The POST has not resolved yet: the composer must not accept an edit
      // that was never part of what was sent, so it stays read-only rather
      // than letting one in that the eventual clear would then discard. Not
      // disabled: that would drop the focus to the page.
      await waitFor(() => expect(box).toHaveAttribute('readonly'));
      expect(box).toHaveFocus();
      await user.keyboard(' and more{Home}{ArrowUp}');
      expect(box).toHaveValue('first correction');

      deferred.resolve(
        new Response(JSON.stringify({ accepted: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      );

      await waitFor(() => expect(box).not.toHaveAttribute('readonly'));
      expect(box).toHaveValue('');
      expect(box).toHaveFocus();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('shows the rejection reason inline when the server refuses', async () => {
    const scenario = createFetchScenario();
    scenario
      .respondWithJson('POST', '/api/chats/chat-1/external-agent/steer', {
        status: 409,
        body: { accepted: false, reasonCode: 'turn-not-steerable', recorded: true },
      })
      .install();

    try {
      const user = userEvent.setup();
      renderInputBar({
        chatId: 'chat-1',
        runner: EXTERNAL_RUNNER,
        externalDescriptor: steerableDescriptor(),
        isGenerating: true,
        disabled: true,
      });

      await user.type(screen.getByRole('textbox'), 'switch to plan mode');
      await user.click(screen.getByRole('button', { name: 'Steer' }));

      // The transcript shows the refused text, so the box does not keep it too.
      await waitFor(() => expect(screen.getByRole('textbox')).toHaveValue(''));
      expect(await screen.findByRole('status')).toHaveTextContent(
        /cannot take new input right now/i
      );
    } finally {
      scenario.restore();
    }
  });

  it('shows the reason the hub gave when a steer fails', async () => {
    const reason = 'Too many requests. Try again in 20 seconds.';
    const scenario = createFetchScenario();
    scenario
      .respondWithJson('POST', '/api/chats/chat-1/external-agent/steer', {
        status: 429,
        body: { error: reason },
      })
      .install();

    try {
      renderInputBar({
        chatId: 'chat-1',
        runner: EXTERNAL_RUNNER,
        externalDescriptor: steerableDescriptor(),
        isGenerating: true,
        disabled: true,
      });

      await userEvent.type(screen.getByRole('textbox'), 'switch to plan mode');
      await userEvent.click(screen.getByRole('button', { name: 'Steer' }));

      expect(await screen.findByText(reason)).toBeInTheDocument();
    } finally {
      scenario.restore();
    }
  });

  /** The request bodies the scenario saw, in order. */
  function steerBodies(scenario: ReturnType<typeof createFetchScenario>) {
    return scenario.fetchMock.mock.calls.map(
      // eslint-disable-next-line @typescript-eslint/no-base-to-string -- The fixture expects the request body to contain serialized JSON.
      ([, init]) => JSON.parse(String(init?.body)) as { clientMessageId: string; text: string }
    );
  }

  it('keeps a refused steer the hub did not record, and resends it under a fresh id', async () => {
    const scenario = createFetchScenario();
    scenario
      .respondWithJson('POST', '/api/chats/chat-1/external-agent/steer', {
        status: 409,
        body: { accepted: false, reasonCode: 'turn-already-completed', recorded: false },
      })
      .install();

    try {
      const user = userEvent.setup();
      renderInputBar({
        chatId: 'chat-1',
        runner: EXTERNAL_RUNNER,
        externalDescriptor: steerableDescriptor(),
        isGenerating: true,
        disabled: true,
      });

      await user.type(screen.getByRole('textbox'), 'switch to plan mode');
      await user.click(screen.getByRole('button', { name: 'Steer' }));
      await screen.findByRole('status');
      expect(screen.getByRole('textbox')).toHaveValue('switch to plan mode');
      await user.click(screen.getByRole('button', { name: 'Steer' }));
      await waitFor(() => expect(scenario.fetchMock).toHaveBeenCalledTimes(2));

      const [first, second] = steerBodies(scenario);
      // A refusal is final for its id, so a resend must not reuse it.
      expect(second?.clientMessageId).not.toBe(first?.clientMessageId);
    } finally {
      scenario.restore();
    }
  });

  describe('when the hub cannot tell whether the agent got the steer', () => {
    function unknownDeliveryScenario() {
      const scenario = createFetchScenario();
      scenario
        .respondWithJson('POST', '/api/chats/chat-1/external-agent/steer', {
          status: 200,
          body: { accepted: false, deliveryUnknown: true },
        })
        .install();
      return scenario;
    }

    function renderSteerable() {
      renderInputBar({
        chatId: 'chat-1',
        runner: EXTERNAL_RUNNER,
        externalDescriptor: steerableDescriptor(),
        isGenerating: true,
        disabled: true,
      });
    }

    it('warns to check the agent first, in a warning tone, and does not resend by itself', async () => {
      const scenario = unknownDeliveryScenario();

      try {
        const user = userEvent.setup();
        renderSteerable();

        await user.type(screen.getByRole('textbox'), 'switch to plan mode');
        await user.click(screen.getByRole('button', { name: 'Steer' }));

        const notice = await screen.findByRole('status');
        expect(notice).toHaveTextContent(en.externalAgents.steer.deliveryUnknownLabel);
        expect(notice).toHaveTextContent(en.externalAgents.steer.deliveryUnknownHint);
        expect(notice.className).toContain('bg-warning-subtle');
        expect(notice.className).not.toContain('bg-danger-subtle');
        // The text now lives in the transcript part; a draft left behind would
        // ride into the next ordinary send.
        expect(screen.getByRole('textbox')).toHaveValue('');
        // Settled, with nothing queued behind it: a resend is the user's to make.
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(scenario.fetchMock).toHaveBeenCalledTimes(1);
      } finally {
        scenario.restore();
      }
    });

    it('sends again under a fresh id only when the user does it', async () => {
      const scenario = unknownDeliveryScenario();

      try {
        const user = userEvent.setup();
        renderSteerable();

        await user.type(screen.getByRole('textbox'), 'switch to plan mode');
        await user.click(screen.getByRole('button', { name: 'Steer' }));
        await screen.findByRole('status');
        await user.type(screen.getByRole('textbox'), 'switch to plan mode');
        await user.click(screen.getByRole('button', { name: 'Steer' }));
        await waitFor(() => expect(scenario.fetchMock).toHaveBeenCalledTimes(2));

        const [first, second] = steerBodies(scenario);
        // The first id's answer is cached as unknown for good, so reusing it
        // would make "send again" a no-op that cannot reach the agent.
        expect(second?.clientMessageId).not.toBe(first?.clientMessageId);
      } finally {
        scenario.restore();
      }
    });
  });

  it('keeps a failed steer, and the id to retry it under, in its own chat', async () => {
    const scenario = createFetchScenario();
    const failure = { status: 500, body: { error: 'runtime disconnected mid-call' } };
    scenario
      .respondWithJson('POST', '/api/chats/chat-1/external-agent/steer', failure)
      .respondWithJson('POST', '/api/chats/chat-2/external-agent/steer', failure)
      .install();
    const composerFor = (chatId: string) => (
      <InputBar
        onSubmit={jest.fn()}
        chatId={chatId}
        runner={EXTERNAL_RUNNER}
        externalDescriptor={steerableDescriptor()}
        isGenerating
        disabled
      />
    );

    try {
      const user = userEvent.setup();
      const { rerender } = render(composerFor('chat-1'));
      await user.type(screen.getByRole('textbox'), 'for chat one');
      await user.click(screen.getByRole('button', { name: 'Steer' }));
      await screen.findByRole('status');

      rerender(composerFor('chat-2'));
      expect(screen.queryByRole('status')).toBeNull();
      await user.type(screen.getByRole('textbox'), 'for chat two');
      await user.click(screen.getByRole('button', { name: 'Steer' }));
      await screen.findByRole('status');

      rerender(composerFor('chat-1'));
      await user.click(screen.getByRole('button', { name: 'Steer' }));
      await waitFor(() => expect(scenario.fetchMock).toHaveBeenCalledTimes(3));

      const [first, second, retry] = steerBodies(scenario);
      expect(second?.clientMessageId).not.toBe(first?.clientMessageId);
      expect(retry).toEqual(first);
    } finally {
      scenario.restore();
    }
  });

  it('sends a steer edited after a failure under a fresh id, which the hub would refuse otherwise', async () => {
    const scenario = createFetchScenario();
    scenario
      .respondWithJson('POST', '/api/chats/chat-1/external-agent/steer', {
        status: 500,
        body: { error: 'runtime disconnected mid-call' },
      })
      .install();

    try {
      const user = userEvent.setup();
      renderInputBar({
        chatId: 'chat-1',
        runner: EXTERNAL_RUNNER,
        externalDescriptor: steerableDescriptor(),
        isGenerating: true,
        disabled: true,
      });

      await user.type(screen.getByRole('textbox'), 'switch to plan mode');
      await user.click(screen.getByRole('button', { name: 'Steer' }));
      await screen.findByRole('status');
      await user.type(screen.getByRole('textbox'), ' first');
      await user.click(screen.getByRole('button', { name: 'Steer' }));
      await waitFor(() => expect(scenario.fetchMock).toHaveBeenCalledTimes(2));

      const [first, edited] = steerBodies(scenario);
      expect(edited?.text).toBe('switch to plan mode first');
      expect(
        edited?.clientMessageId,
        `(steer id of an edited text): expected a new id | received: ${first?.clientMessageId} again`
      ).not.toBe(first?.clientMessageId);
    } finally {
      scenario.restore();
    }
  });

  it('resends a steer that failed without an answer under the same id', async () => {
    const scenario = createFetchScenario();
    scenario
      .respondWithJson('POST', '/api/chats/chat-1/external-agent/steer', {
        status: 500,
        body: { error: 'runtime disconnected mid-call' },
      })
      .install();

    try {
      const user = userEvent.setup();
      renderInputBar({
        chatId: 'chat-1',
        runner: EXTERNAL_RUNNER,
        externalDescriptor: steerableDescriptor(),
        isGenerating: true,
        disabled: true,
      });

      await user.type(screen.getByRole('textbox'), 'switch to plan mode');
      await user.click(screen.getByRole('button', { name: 'Steer' }));
      await screen.findByRole('status');
      await user.click(screen.getByRole('button', { name: 'Steer' }));
      await waitFor(() => expect(scenario.fetchMock).toHaveBeenCalledTimes(2));

      const [first, second] = steerBodies(scenario);
      // Delivery is unknown, so the server must see the same id and answer the
      // first attempt's outcome instead of dispatching a second steer.
      expect(second).toEqual(first);
      expect(screen.getByRole('textbox')).toHaveValue('switch to plan mode');
    } finally {
      scenario.restore();
    }
  });
});

describe('InputBar — external thread usage', () => {
  it('renders cumulative usage from threadUsage next to the composer chrome', () => {
    renderInputBar({
      threadUsage: {
        last: { inputTokens: 1200, outputTokens: 80 },
        total: { totalTokens: 50_000 },
      },
    });

    expect(screen.getByTestId('external-usage')).toBeTruthy();
    expect(screen.getByTestId('external-usage-turn').textContent).toContain('1.2k');
    expect(screen.getByTestId('external-usage-thread').textContent).toContain('50k');
  });

  it('renders nothing when no vendor usage has been reported', () => {
    renderInputBar({});

    expect(screen.queryByTestId('external-usage')).toBeNull();
  });
});

/**
 * The composer acts as the runner, so its frame carries the runner's colour.
 * Asserted at the one property everything else reads rather than at each
 * border and fill, which are CSS and therefore not observable from here.
 */
describe('InputBar — the runner it is dressed as', () => {
  it('hands MangoStudio chats the mango accent, so the default is unchanged', () => {
    renderInputBar({ runner: { kind: 'mangostudio', agentId: 'default' } });

    expect(screen.getByTestId('composer').style.getPropertyValue('--composer-accent')).toBe(
      'var(--color-agent-mango)'
    );
  });

  it('switches the whole frame to the vendor colour for an external runner', () => {
    renderInputBar({ runner: { kind: 'external', targetId: 'codex' } });

    expect(screen.getByTestId('composer').style.getPropertyValue('--composer-accent')).toBe(
      'var(--color-agent-codex)'
    );
  });

  // One primary action, one colour (docs/design/decisions.md #7): the runner shows
  // on the frame, the prompt mark, the caret and its chip, never on Send. The old
  // button painted `var(--composer-send-fill)` inline, which is what this pins gone.
  it('keeps Send on the product accent whichever runner answers', () => {
    for (const runner of [
      { kind: 'mangostudio', agentId: 'default' },
      { kind: 'external', targetId: 'codex' },
    ] as const) {
      const { unmount } = renderInputBar({ runner });

      const send = screen.getByRole('button', { name: 'Send' });
      expect(send.className).toContain('bg-accent');
      expect(send.getAttribute('style')).toBeNull();
      unmount();
    }
  });

  it('names the vendor in the placeholder, and only the vendor', () => {
    const { unmount } = renderInputBar({ runner: { kind: 'external', targetId: 'claude' } });
    expect(screen.getByRole('textbox')).toHaveAttribute('placeholder', 'Message Claude Code…');
    unmount();

    // MangoStudio's own runner has no product name to say back, so it keeps
    // the generic prompt.
    renderInputBar({ runner: { kind: 'mangostudio', agentId: 'default' } });
    expect(screen.getByRole('textbox')).toHaveAttribute(
      'placeholder',
      'Ask the AI model anything…'
    );
  });
});
