/** The connector list tells "none yet" from "could not be loaded". */

import { describe, expect, it } from 'bun:test';

import type { ModelCatalogResponse } from '@mangostudio/shared/catalog';
import type { Connector } from '@mangostudio/shared/connectors';
import { en } from '@mangostudio/shared/i18n';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import userEvent from '@testing-library/user-event';

import { ConnectorsSettings } from '../../../src/features/settings/connectors';
import { connectorKeys } from '../../../src/features/settings/connectors/hooks/use-connectors';
import { act, render, screen, waitFor, within } from '../../support/harness/render';
import { installFetchScenario } from '../../support/mocks/create-fetch-scenario';

const labels = en.settings.connectors;
const CATALOG: ModelCatalogResponse = {
  configured: false,
  status: 'idle',
  allModels: [],
  textModels: [],
  imageModels: [],
  discoveredTextModels: [],
  discoveredImageModels: [],
};

const connector: Connector = {
  id: 'c1',
  name: 'work',
  provider: 'openai',
  configured: true,
  source: 'environment',
  maskedSuffix: '****9999',
  updatedAt: 1,
  lastValidatedAt: null,
  lastValidationError: null,
  enabledModels: [],
  userId: 'u1',
  baseUrl: null,
};

describe('ConnectorsSettings', () => {
  const scenario = installFetchScenario();

  it('reports a failed load and retries, without inviting a first connector', async () => {
    scenario.respondWithJson('GET', '/api/settings/connectors', {
      status: 500,
      body: { error: 'injected failure', code: 'INTERNAL' },
    });
    render(
      <ConnectorsSettings modelCatalog={CATALOG} reloadModelCatalog={() => Promise.resolve()} />
    );

    // Nor does it claim "none" before the answer is in.
    expect(screen.queryByText(labels.emptyTitle)).not.toBeInTheDocument();
    expect(await screen.findByText(labels.loadError)).toBeInTheDocument();
    expect(screen.queryByText(labels.emptyTitle)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: labels.addButton })).not.toBeInTheDocument();

    scenario.respondWithJson('GET', '/api/settings/connectors', { body: { connectors: [] } });
    await userEvent.click(screen.getByRole('button', { name: en.common.retry }));
    expect(await screen.findByText(labels.emptyTitle)).toBeInTheDocument();
  });

  it('offers the models of a connector right after adding it', async () => {
    const added: Connector = { ...connector, id: 'c2', name: 'mine', provider: 'gemini' };
    const model = (provider: 'gemini' | 'openai') => ({
      modelId: `${provider}-one`,
      displayName: `${provider}-one`,
      resourceName: `${provider}-one`,
      supportedActions: [],
      provider,
    });
    scenario.respondWithJson('GET', '/api/settings/connectors', { body: { connectors: [] } });
    scenario.respondWithJson('POST', '/api/settings/connectors', { body: added });
    render(
      <ConnectorsSettings
        modelCatalog={{ ...CATALOG, discoveredTextModels: [model('gemini'), model('openai')] }}
        reloadModelCatalog={() => Promise.resolve()}
      />
    );
    await userEvent.click((await screen.findAllByRole('button', { name: labels.addButton }))[0]);
    const form = await screen.findByRole('dialog');
    await userEvent.type(within(form).getByLabelText(labels.nameLabel), 'mine');
    await userEvent.type(within(form).getByLabelText(labels.apiKeyLabel), 'secret-key');
    scenario.respondWithJson('GET', '/api/settings/connectors', { body: { connectors: [added] } });
    await userEvent.click(within(form).getByRole('button', { name: labels.addButton }));

    const chooser = await screen.findByRole('dialog', { name: labels.modelsModalTitle });
    expect(within(chooser).getAllByText('gemini-one')[0]).toBeInTheDocument();
    expect(within(chooser).queryByText('openai-one')).not.toBeInTheDocument();
    expect(screen.getByText(labels.noModelsEnabled)).toBeInTheDocument();
  });

  it('shows a switch made in another tab and saves only what was switched here', async () => {
    const model = (modelId: string) => ({
      modelId,
      displayName: modelId,
      resourceName: modelId,
      supportedActions: [],
      provider: 'openai' as const,
    });
    const listed = (enabledModels: string[]) => ({
      body: { connectors: [{ ...connector, enabledModels }] },
    });
    scenario.respondWithJson('GET', '/api/settings/connectors', listed(['first', 'second']));
    scenario.respondWithJson('PATCH', '/api/settings/connectors/c1/models', {
      body: { success: true },
    });
    const queryClient = new QueryClient();
    render(
      <QueryClientProvider client={queryClient}>
        <ConnectorsSettings
          modelCatalog={{
            ...CATALOG,
            discoveredTextModels: [model('first'), model('second'), model('third')],
          }}
          reloadModelCatalog={() => Promise.resolve()}
        />
      </QueryClientProvider>
    );
    await userEvent.click(await screen.findByRole('button', { name: labels.configureModels }));
    const dialog = await screen.findByRole('dialog', { name: labels.modelsModalTitle });
    const toggle = (modelId: string) =>
      within(dialog).getByRole('checkbox', { name: new RegExp(modelId) });
    expect(toggle('first')).toBeChecked();

    // Another tab switches `first` off; the `models` signal reads the list again.
    scenario.respondWithJson('GET', '/api/settings/connectors', listed(['second']));
    await act(() => queryClient.invalidateQueries({ queryKey: connectorKeys.status }));
    await waitFor(() => expect(toggle('first')).not.toBeChecked());

    scenario.respondWithJson('GET', '/api/settings/connectors', listed(['second', 'third']));
    await userEvent.click(toggle('third'));
    await waitFor(() => expect(toggle('third')).toBeChecked());

    const saved = scenario.fetchMock.mock.calls
      .filter(([, init]) => init?.method && init.method.toUpperCase() !== 'GET')
      .map(([, init]) => [init?.method?.toUpperCase(), JSON.parse(init?.body as string)]);
    expect(saved).toEqual([['PATCH', { modelId: 'third', enabled: true }]]);
    expect(toggle('first')).not.toBeChecked();
  });

  it('says which file kept the key when a delete is refused', async () => {
    scenario.respondWithJson('GET', '/api/settings/connectors', {
      body: { connectors: [connector] },
    });
    scenario.respondWithJson('DELETE', '/api/settings/connectors/c1', {
      status: 500,
      body: { error: 'untranslated', code: 'CONNECTOR_KEY_NOT_REMOVED' },
    });
    render(
      <ConnectorsSettings modelCatalog={CATALOG} reloadModelCatalog={() => Promise.resolve()} />
    );

    await userEvent.click(await screen.findByRole('button', { name: labels.deleteConnector }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(within(dialog).getByRole('button', { name: labels.deleteConnector }));

    expect(
      await screen.findByText(labels.keyNotRemoved.replace('{file}', '.env'))
    ).toBeInTheDocument();
    expect(screen.getByText('work')).toBeInTheDocument();
  });

  it('says once which key the keychain kept after a delete', async () => {
    scenario.respondWithJson('GET', '/api/settings/connectors', {
      body: { connectors: [connector] },
    });
    scenario.respondWithJson('DELETE', '/api/settings/connectors/c1', {
      body: {
        success: true,
        secretsLeft: { place: 'keychain', entries: ['openai-api-key:c1'] },
      },
    });
    render(
      <ConnectorsSettings modelCatalog={CATALOG} reloadModelCatalog={() => Promise.resolve()} />
    );

    await userEvent.click(await screen.findByRole('button', { name: labels.deleteConnector }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(within(dialog).getByRole('button', { name: labels.deleteConnector }));

    expect(
      await screen.findByText(labels.secretsLeft.keychain.replace('{entries}', 'openai-api-key:c1'))
    ).toBeInTheDocument();
    expect(screen.queryByText(labels.deleteSuccess)).not.toBeInTheDocument();
  });
});
