/**
 * What the trust dialog says it is granting, per vendor.
 *
 * The rules and MCP lines apply to every gated vendor; the hooks-and-plugins line
 * is the Antigravity CLI's alone, so showing it under Cursor would state a
 * behavior nobody verified for that vendor.
 */

import { afterEach, describe, expect, it } from 'bun:test';

import userEvent from '@testing-library/user-event';

import { ExternalWorkspaceTrustGate } from '@/features/external-agents/ExternalWorkspaceTrustGate';
import {
  promptExternalWorkspaceTrust,
  settleExternalWorkspaceTrust,
} from '@/features/external-agents/workspace-trust-prompt';

import { act, render, screen } from '../../../support/harness/render';
import { createFetchScenario } from '../../../support/mocks/create-fetch-scenario';

const HOOKS_AND_PLUGINS = /hook commands in this folder/i;

function openTrustPromptFor(targetId: string): void {
  render(<ExternalWorkspaceTrustGate />);
  act(() => {
    void promptExternalWorkspaceTrust({
      chatId: 'chat-1',
      workspacePath: '/home/someone/repo',
      targetId,
      environmentId: 'local',
    });
  });
}

describe('ExternalWorkspaceTrustGate', () => {
  afterEach(() => {
    act(() => settleExternalWorkspaceTrust(false));
  });

  it('adds the hooks-and-plugins line for the Antigravity CLI', () => {
    openTrustPromptFor('antigravity');

    expect(
      screen.queryByText(HOOKS_AND_PLUGINS),
      '(trust dialog, antigravity): expected the hooks-and-plugins line | received none'
    ).not.toBeNull();
    expect(screen.queryByText(/loads the rules and project configuration/i)).not.toBeNull();
  });

  it('shows the reason the hub gave for refusing the grant', async () => {
    const reason = 'This chat now uses another folder.';
    const scenario = createFetchScenario();
    scenario
      .respondWithJson('POST', '/api/chats/chat-1/external-agent/trust-workspace', {
        status: 409,
        body: { error: reason },
      })
      .install();
    try {
      openTrustPromptFor('cursor');
      await userEvent.click(screen.getByRole('button', { name: 'Trust this folder' }));

      expect(await screen.findByText(reason)).toBeInTheDocument();
    } finally {
      scenario.restore();
    }
  });

  it('keeps that line out of the Cursor dialog', () => {
    openTrustPromptFor('cursor');

    expect(
      screen.queryByText(HOOKS_AND_PLUGINS),
      '(trust dialog, cursor): expected no hooks-and-plugins line | received one'
    ).toBeNull();
    expect(screen.queryByText(/loads the rules and project configuration/i)).not.toBeNull();
  });
});
