/**
 * A dialog whose write is running stays until it answers: closing it would hide
 * the result of a write that still happens, and the late answer would act on
 * whatever was opened next. Each case tries Escape and the dialog's own way out.
 */

import { describe, expect, it, jest } from 'bun:test';

import { en } from '@mangostudio/shared/i18n';
import { messages as environmentsMessages } from '@mangostudio/shared/i18n/en-environments';
import { messages as gitMessages } from '@mangostudio/shared/i18n/en-git';
import { messages as settingsMessages } from '@mangostudio/shared/i18n/en-settings';
import type { McpServer } from '@mangostudio/shared/mcp';
import userEvent, { type UserEvent } from '@testing-library/user-event';

import { AddEnvironmentDialog } from '../../../src/features/environments/components/AddEnvironmentDialog';
import { IdentityEditDialog } from '../../../src/features/environments/identity/IdentityEditDialog';
import { resolveToolIdentity } from '../../../src/features/environments/identity/resolve';
import { ExternalSessionPicker } from '../../../src/features/external-agents/ExternalSessionPicker';
import { AddConnectorModal } from '../../../src/features/settings/connectors/components/AddConnectorModal';
import { ExportServersDialog } from '../../../src/features/settings/mcp/components/ExportServersDialog';
import { ImportServersDialog } from '../../../src/features/settings/mcp/components/ImportServersDialog';
import { McpServerForm } from '../../../src/features/settings/mcp/components/McpServerForm';
import { BranchControl } from '../../../src/features/workspace/BranchControl';
import { StashSheet } from '../../../src/features/workspace/StashSheet';
import { WorkdirPickerDialog } from '../../../src/features/workspace/WorkdirPickerDialog';
import { formatMessage } from '../../../src/lib/i18n-format';
import { act, fireEvent, render, screen, waitFor, within } from '../../support/harness/render';
import { installFetchScenario } from '../../support/mocks/create-fetch-scenario';
import { holdRequest } from '../../support/mocks/hold-request';

const scenario = installFetchScenario();
const git = gitMessages.git;
const mcp = settingsMessages.settings.mcp;

/** Fails when the dialog can still be left, by its `wayOut` button or by Escape. */
async function expectDialogStays(
  user: UserEvent,
  onClose: jest.Mock,
  wayOut: string
): Promise<void> {
  const button = screen.getByRole('button', { name: wayOut });
  expect(button, `"${wayOut}" while the write runs`).toBeDisabled();
  await user.click(button);
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(onClose, `closed while the write runs, past "${wayOut}"`).not.toHaveBeenCalled();
}

const SERVER = {
  id: 'srv-1',
  name: 'Docs',
  slug: 'docs',
  transport: 'http',
  environmentId: 'local',
  command: null,
  args: [],
  env: {},
  secretEnvNames: [],
  url: 'https://docs.example.test/mcp',
  headerNames: [],
  enabled: true,
  timeoutMs: null,
  status: 'disconnected',
  createdAt: 1,
  updatedAt: 1,
  revision: '"1"',
} satisfies McpServer;

describe('a dialog with a write in flight', () => {
  it('keeps the connector form while the key is checked', async () => {
    const onClose = jest.fn();
    const user = userEvent.setup();
    render(
      <AddConnectorModal
        form={{
          provider: 'gemini',
          name: 'Work',
          apiKey: 'test-key',
          source: 'bun-secrets',
          baseUrl: '',
          organizationId: '',
          projectId: '',
        }}
        setForm={jest.fn()}
        isSaving
        formError={null}
        showKey={false}
        setShowKey={jest.fn()}
        onSubmit={jest.fn()}
        onOAuthSuccess={jest.fn()}
        onClose={onClose}
      />
    );

    await expectDialogStays(user, onClose, settingsMessages.settings.connectors.cancelButton);
  });

  it('keeps the MCP server form while it saves', async () => {
    scenario.respondWithJson('GET', '/api/environments', { body: [] });
    const onClose = jest.fn();
    const user = userEvent.setup();
    render(
      <McpServerForm
        server={SERVER}
        isSaving
        submitError={null}
        onConflictSettled={jest.fn()}
        onSubmit={jest.fn()}
        onClose={onClose}
      />
    );

    await expectDialogStays(user, onClose, mcp.cancelButton);
  });

  it('keeps the environment form, and its way to the guided flow, while it creates', async () => {
    const labels = environmentsMessages.environments.entities.add;
    scenario
      .respondWithJson('GET', '/api/environments/wsl', {
        body: { available: false, distributions: [] },
      })
      .respondWithJson('GET', '/api/environments/containers', {
        body: { available: false, engines: [] },
      })
      .respondWithJson('GET', '/api/environments', { body: [] })
      .respondWithJson('POST', '/api/environments', { status: 500, body: { error: 'no' } });
    const held = holdRequest(scenario, 'POST', '/api/environments');
    const onClose = jest.fn();
    const user = userEvent.setup();
    render(<AddEnvironmentDialog onClose={onClose} onStartOnboarding={jest.fn()} />);

    await user.type(screen.getByLabelText(labels.nameLabel), 'Build host{Enter}');

    await expectDialogStays(user, onClose, labels.cancel);
    expect(screen.getByTestId('add-environment-onboarding')).toBeDisabled();
    act(held.release);
    // The refusal lands in the dialog that asked for it.
    expect(await screen.findByRole('alert')).toBeInTheDocument();
  });

  it('keeps the identity dialog while it saves', async () => {
    const labels = environmentsMessages.environments.identity;
    scenario.respondWithJson('PUT', '/api/tool-identities/agent%3Aclaude', {
      status: 500,
      body: { error: 'no' },
    });
    const held = holdRequest(scenario, 'PUT', '/api/tool-identities/agent%3Aclaude');
    const onClose = jest.fn();
    const user = userEvent.setup();
    render(
      <IdentityEditDialog
        identity={resolveToolIdentity({}, 'agent:claude', 'Claude Code')}
        defaultName="Claude Code"
        onClose={onClose}
      />
    );

    await user.type(screen.getByLabelText(labels.nameLabel), 'Work{Enter}');

    await expectDialogStays(user, onClose, labels.cancel);
    act(held.release);
    expect(await screen.findByText(labels.saveFailed)).toBeInTheDocument();
  });

  it('keeps the MCP import while it reads the source', async () => {
    scenario.respondWithJson('POST', '/api/mcp/servers/portability/import/preview', {
      status: 500,
      body: { error: 'no' },
    });
    holdRequest(scenario, 'POST', '/api/mcp/servers/portability/import/preview');
    const onClose = jest.fn();
    const user = userEvent.setup();
    render(<ImportServersDialog onClose={onClose} />);

    await user.click(screen.getByRole('button', { name: mcp.import.sourcePath }));
    await user.type(screen.getByLabelText(mcp.import.pathLabel), '/srv/mcp.json');
    await user.click(screen.getByRole('button', { name: mcp.import.previewButton }));

    await expectDialogStays(user, onClose, mcp.cancelButton);
  });

  it('keeps the MCP export while it is prepared', async () => {
    holdRequest(scenario, 'POST', '/api/mcp/servers/portability/export');
    const onClose = jest.fn();
    const user = userEvent.setup();
    render(<ExportServersDialog servers={[SERVER]} onClose={onClose} />);

    await user.click(screen.getByRole('button', { name: mcp.portability.previewExport }));

    await expectDialogStays(user, onClose, mcp.cancelButton);
  });

  it('keeps the session picker while a session is adopted', async () => {
    const onClose = jest.fn();
    const user = userEvent.setup();
    render(
      <ExternalSessionPicker
        environmentId="local"
        environmentName="this laptop"
        agents={[]}
        adoptingId="thread-1"
        onAdopt={jest.fn()}
        onClose={onClose}
      />
    );

    await expectDialogStays(user, onClose, en.externalAgents.disclosure.close);
  });

  it('keeps the stash sheet while it saves', async () => {
    scenario.respondWithJson('GET', '/api/git/stashes?chatId=c1', { body: { stashes: [] } });
    holdRequest(scenario, 'POST', '/api/git/stash');
    const onClose = jest.fn();
    const user = userEvent.setup();
    render(<StashSheet chatId="c1" onClose={onClose} />);

    await user.click(screen.getByRole('button', { name: git.stash.save }));

    await expectDialogStays(user, onClose, git.stash.close);
  });

  it('keeps the branch rename dialog while it renames', async () => {
    scenario.respondWithJson('GET', '/api/git/branches?chatId=c1', {
      body: {
        branches: [
          { name: 'main', current: true, ahead: 0, behind: 0 },
          { name: 'topic', current: false, ahead: 0, behind: 0 },
        ],
        remotes: [],
      },
    });
    scenario.respondWithJson('GET', '/api/github/prs?chatId=c1&filter=all', {
      body: { state: 'unavailable' },
    });
    holdRequest(scenario, 'POST', '/api/git/branches/rename');
    const user = userEvent.setup();
    render(
      <BranchControl
        chatId="c1"
        branch={{ name: 'main', ahead: 0, behind: 0 }}
        detachedLabel="detached"
      />
    );

    await user.click(screen.getByLabelText(git.branch.menu));
    await user.click(
      await screen.findByRole('button', {
        name: formatMessage(git.branch.itemMenu, { branch: 'topic' }),
      })
    );
    await user.click(await screen.findByRole('menuitem', { name: git.branch.rename }));
    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByLabelText(git.branch.renameLabel), '-2{Enter}');

    const cancel = within(dialog).getByRole('button', { name: git.branch.renameCancel });
    await waitFor(() => expect(cancel).toBeDisabled());
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(dialog).toBeInTheDocument();
  });

  it('keeps the folder picker while the folder is set', async () => {
    scenario.respondWithJson('GET', '/api/workspace/fs?path=%2Fsrv&chatId=c1', {
      body: { path: '/srv', parent: '/', entries: [], home: '/srv', roots: ['/'], separator: '/' },
    });
    const chosen = Promise.withResolvers<undefined>();
    const onClose = jest.fn();
    const user = userEvent.setup();
    render(
      <WorkdirPickerDialog
        open
        chatId="c1"
        initialPath="/srv"
        onSelect={() => chosen.promise}
        onClose={onClose}
      />
    );

    await user.click(screen.getByRole('button', { name: en.workspace.selectFolder }));

    await expectDialogStays(user, onClose, en.workspace.close);
    await act(async () => {
      chosen.resolve(undefined);
      await chosen.promise;
    });
    expect(screen.getByRole('button', { name: en.workspace.close })).toBeEnabled();
  });
});
