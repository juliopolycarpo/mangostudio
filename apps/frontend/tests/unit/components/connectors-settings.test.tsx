/** The connector list tells "none yet" from "could not be loaded". */

import { describe, expect, it } from 'bun:test';

import type { ModelCatalogResponse } from '@mangostudio/shared/catalog';
import type { Connector } from '@mangostudio/shared/connectors';
import { en } from '@mangostudio/shared/i18n';
import userEvent from '@testing-library/user-event';

import { ConnectorsSettings } from '../../../src/features/settings/connectors';
import { render, screen, within } from '../../support/harness/render';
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
