/** The sub-agent cards of a chat follow the setting, for live and for stored turns. */

import { describe, expect, it } from 'bun:test';

import { DEFAULT_APP_SETTINGS } from '@mangostudio/shared/app-settings';
import type { MessagePart } from '@mangostudio/shared/types';

import { MessageParts } from '../../../src/features/chat/components/MessageParts';
import { deriveTurnStatus } from '../../../src/features/chat/lib/turn-status';
import { render, screen, waitFor } from '../../support/harness/render';
import { installFetchScenario } from '../../support/mocks/create-fetch-scenario';
import { ToolIdentitiesProbe } from '../../support/mocks/tool-identities';

describe('sub-agent cards', () => {
  const scenario = installFetchScenario();

  it.each([
    ['a stored turn', false],
    ['a live turn', true],
  ])('hides the subagent card of %s when the cards are off', async (_turn, isGenerating) => {
    scenario.respondWithJson('GET', '/api/settings/app', {
      body: {
        ...DEFAULT_APP_SETTINGS,
        multiAgentSettings: { ...DEFAULT_APP_SETTINGS.multiAgentSettings, traceVisibility: 'off' },
      },
    });
    const parts: MessagePart[] = [
      { type: 'text', text: 'Asking Explore.' },
      {
        type: 'subagent_trace',
        toolCallId: 'delegate-1',
        agentId: 'explore',
        agentName: 'Explore',
        status: isGenerating ? 'running' : 'completed',
        summary: 'Found the relevant files.',
        toolCallCount: 0,
        messages: [],
        tools: [],
      },
    ];

    render(
      <ToolIdentitiesProbe>
        {(toolIdentities) => (
          <MessageParts
            parts={parts}
            messageId="message-1"
            isStreaming={isGenerating}
            status={deriveTurnStatus(parts, isGenerating)}
            toolIdentities={toolIdentities}
          />
        )}
      </ToolIdentitiesProbe>
    );

    expect(await screen.findByText('Asking Explore.')).toBeInTheDocument();
    // The cards show until the setting has loaded.
    await waitFor(() => expect(screen.queryByText('Explore')).not.toBeInTheDocument());
    expect(screen.getByText('Asking Explore.')).toBeInTheDocument();
  });
});
