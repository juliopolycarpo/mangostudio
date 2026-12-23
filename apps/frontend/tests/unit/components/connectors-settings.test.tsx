/** The connector list tells "none yet" from "could not be loaded". */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import type { ModelCatalogResponse } from '@mangostudio/shared/catalog';
import { en } from '@mangostudio/shared/i18n';
import userEvent from '@testing-library/user-event';

import { ConnectorsSettings } from '../../../src/features/settings/connectors';
import { render, screen } from '../../support/harness/render';
import { createFetchScenario } from '../../support/mocks/create-fetch-scenario';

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

describe('ConnectorsSettings', () => {
  const scenario = createFetchScenario();

  beforeEach(() => {
    scenario.install();
  });

  afterEach(() => {
    scenario.restore();
  });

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
});
