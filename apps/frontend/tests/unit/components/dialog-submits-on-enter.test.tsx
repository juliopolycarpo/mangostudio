/**
 * Enter in a text field does what the dialog's primary action does, in every
 * dialog that is one text form with one primary action.
 */

import { describe, expect, it, jest } from 'bun:test';

import { API_KEY_EXPIRY_MAX_DAYS } from '@mangostudio/shared/api-keys';
import { messages as environmentsMessages } from '@mangostudio/shared/i18n/en-environments';
import { messages as gitMessages } from '@mangostudio/shared/i18n/en-git';
import { messages as settingsMessages } from '@mangostudio/shared/i18n/en-settings';
import userEvent from '@testing-library/user-event';

import { AddEnvironmentDialog } from '../../../src/features/environments/components/AddEnvironmentDialog';
import { IdentityEditDialog } from '../../../src/features/environments/identity/IdentityEditDialog';
import { resolveToolIdentity } from '../../../src/features/environments/identity/resolve';
import { AddConnectorModal } from '../../../src/features/settings/connectors/components/AddConnectorModal';
import { useConnectorForm } from '../../../src/features/settings/connectors/hooks/use-connector-form';
import { CreateApiKeyDialog } from '../../../src/features/settings/external-api/components/CreateApiKeyDialog';
import { StashSheet } from '../../../src/features/workspace/StashSheet';
import { formatMessage } from '../../../src/lib/i18n-format';
import { render, screen, waitFor } from '../../support/harness/render';
import { installFetchScenario } from '../../support/mocks/create-fetch-scenario';

const scenario = installFetchScenario();

/** Paths of the requests that changed something, oldest first. */
function writes(): string[] {
  return scenario.fetchMock.mock.calls.flatMap(([input, init]) => {
    const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
    const address = input instanceof Request ? input.url : String(input);
    const { pathname } = new URL(address, 'http://localhost');
    return method === 'GET' ? [] : [`${method} ${pathname}`];
  });
}

async function expectOneWrite(expected: string): Promise<void> {
  await waitFor(() =>
    expect(writes(), `expected one request after Enter: ${expected}`).toEqual([expected])
  );
}

function ConnectorDialog({ onAdded }: { readonly onAdded: () => void }) {
  const { submit, ...form } = useConnectorForm({
    onSuccess: onAdded,
    errorRequired: 'Name and key are required',
    baseUrlRequired: 'URL is required',
    addError: 'Not added',
    keyCheckErrors: settingsMessages.settings.connectors.keyCheckErrors,
  });
  return (
    <AddConnectorModal
      {...form}
      onSubmit={() => void submit()}
      onOAuthSuccess={jest.fn()}
      onClose={jest.fn()}
    />
  );
}

describe('Enter in a text field of a dialog', () => {
  it('adds the connector, and replaces the error of the try before', async () => {
    scenario.respondWithJson('POST', '/api/settings/connectors', {
      status: 201,
      body: { id: 'connector-1' },
    });
    const labels = settingsMessages.settings.connectors;
    const onAdded = jest.fn();
    const user = userEvent.setup();
    render(<ConnectorDialog onAdded={onAdded} />);

    await user.type(screen.getByLabelText(labels.nameLabel), 'Work{Enter}');
    expect(screen.getByText('Name and key are required')).toBeInTheDocument();
    expect(writes()).toEqual([]);

    await user.type(screen.getByLabelText(labels.apiKeyLabel), 'test-key{Enter}');
    await expectOneWrite('POST /api/settings/connectors');
    await waitFor(() => expect(onAdded).toHaveBeenCalledTimes(1));
    expect(screen.queryByText('Name and key are required')).toBeNull();
  });

  it('adds the environment, once there is enough to add', async () => {
    scenario
      .respondWithJson('GET', '/api/environments/wsl', {
        body: { available: false, distributions: [], reason: 'not-windows' },
      })
      .respondWithJson('POST', '/api/environments', { status: 201, body: { id: 'build-host' } });
    const labels = environmentsMessages.environments.entities.add;
    const onClose = jest.fn();
    const user = userEvent.setup();
    render(<AddEnvironmentDialog onClose={onClose} />);

    const name = screen.getByLabelText(labels.nameLabel);
    await user.type(name, '{Enter}');
    expect(writes()).toEqual([]);

    await user.type(name, 'Build host{Enter}');
    await expectOneWrite('POST /api/environments');
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it('saves the name and monogram of a tool', async () => {
    const identity = resolveToolIdentity({}, 'agent:claude', 'Claude Code');
    scenario.respondWithJson('PUT', '/api/tool-identities/agent%3Aclaude', {
      body: {
        identity: {
          subjectKey: 'agent:claude',
          displayName: null,
          monogram: 'ZZ',
          image: null,
          updatedAt: 1,
        },
      },
    });
    const onClose = jest.fn();
    const user = userEvent.setup();
    render(<IdentityEditDialog identity={identity} defaultName="Claude Code" onClose={onClose} />);

    await user.type(
      screen.getByLabelText(environmentsMessages.environments.identity.monogramLabel),
      'ZZ{Enter}'
    );
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(writes()).toHaveLength(1);
  });

  it('creates the API key, and keeps its own message for days out of range', async () => {
    scenario.respondWithJson('POST', '/api/api-keys', {
      status: 500,
      body: { error: 'Key store is full' },
    });
    const labels = settingsMessages.settings.externalApi.createDialog;
    const user = userEvent.setup();
    render(<CreateApiKeyDialog onClose={jest.fn()} />);

    await user.type(screen.getByLabelText(labels.nameLabel), 'CI');
    const days = screen.getByLabelText(labels.expiresLabel);
    await user.type(days, `${API_KEY_EXPIRY_MAX_DAYS + 1}{Enter}`);
    expect(
      screen.getByText(
        formatMessage(labels.expiresInvalid, { max: String(API_KEY_EXPIRY_MAX_DAYS) })
      )
    ).toBeInTheDocument();
    expect(writes()).toEqual([]);

    await user.clear(days);
    await user.type(days, '30{Enter}');
    await expectOneWrite('POST /api/api-keys');
    expect(await screen.findByText('Key store is full')).toBeInTheDocument();
  });

  it('saves the stash under its message', async () => {
    scenario
      .respondWithJson('GET', '/api/git/stashes?chatId=chat-1', { body: { stashes: [] } })
      .respondWithJson('POST', '/api/git/stash', {
        status: 500,
        body: { error: 'Index is locked' },
      });
    const user = userEvent.setup();
    render(<StashSheet chatId="chat-1" onClose={jest.fn()} />);

    await user.type(screen.getByLabelText(gitMessages.git.stash.messageLabel), 'half done{Enter}');
    await expectOneWrite('POST /api/git/stash');
    expect(await screen.findByText('Index is locked')).toBeInTheDocument();
  });
});

describe('a connector key the provider refuses', () => {
  it('is explained in the dialog with the text of the reason', async () => {
    scenario.respondWithJson('POST', '/api/settings/connectors', {
      status: 422,
      body: {
        error: 'The provider rejected the API key. (HTTP 401)',
        code: 'VALIDATION',
        details: { reason: 'key-rejected', status: '401' },
      },
    });
    const labels = settingsMessages.settings.connectors;
    const user = userEvent.setup();
    render(<ConnectorDialog onAdded={jest.fn()} />);

    await user.type(screen.getByLabelText(labels.nameLabel), 'refused');
    await user.type(screen.getByLabelText(labels.apiKeyLabel), 'sk-live-refused{Enter}');

    expect(
      await screen.findByText(
        formatMessage(labels.keyCheckErrors['key-rejected'], { status: '401' })
      )
    ).toBeInTheDocument();
  });
});
