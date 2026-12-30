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
import { useExternalWorkspaceTrust } from '@/features/external-agents/useExternalWorkspaceTrust';
import {
  promptExternalWorkspaceTrust,
  settleExternalWorkspaceTrust,
} from '@/features/external-agents/workspace-trust-prompt';

import { act, flushAsyncRender, render, screen, waitFor } from '../../../support/harness/render';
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

  it('rereads the trusted folders once trust is given from a chat', async () => {
    const scenario = createFetchScenario();
    scenario
      .respondWithJson('GET', '/api/external-agents/workspace-trust', { body: { grants: [] } })
      .respondWithJson('POST', '/api/chats/chat-1/external-agent/trust-workspace', {
        body: { workspacePath: '/home/someone/repo' },
      })
      .install();
    const listReads = () =>
      scenario.fetchMock.mock.calls.filter(([url]) =>
        String(url as string | URL).endsWith('/workspace-trust')
      ).length;
    // Stands in for the Settings list, read before the grant existed.
    function TrustList() {
      useExternalWorkspaceTrust();
      return null;
    }
    try {
      render(
        <>
          <TrustList />
          <ExternalWorkspaceTrustGate />
        </>
      );
      await flushAsyncRender();
      expect(listReads()).toBe(1);

      act(() => {
        void promptExternalWorkspaceTrust({
          chatId: 'chat-1',
          workspacePath: '/home/someone/repo',
          targetId: 'cursor',
          environmentId: 'local',
        });
      });
      await userEvent.click(screen.getByRole('button', { name: 'Trust this folder' }));

      await waitFor(() => expect(listReads()).toBe(2));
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
