import { describe, expect, it, jest } from 'bun:test';

import type { ModelCatalogResponse } from '@mangostudio/shared/catalog';
import type { Connector } from '@mangostudio/shared/connectors';
import userEvent from '@testing-library/user-event';

import { ConnectorModelsModal } from '../../../src/features/settings/connectors/components/ConnectorModelsModal';
import { fireEvent, render, screen } from '../../support/harness/render';

const CONNECTOR: Connector = {
  id: 'connector_google',
  name: 'Google AI',
  provider: 'gemini',
  configured: true,
  source: 'config-file',
  maskedSuffix: null,
  updatedAt: 1,
  lastValidatedAt: null,
  lastValidationError: null,
  enabledModels: ['imagen-3'],
  userId: null,
  baseUrl: null,
};

const MODEL_CATALOG: ModelCatalogResponse = {
  configured: true,
  status: 'ready',
  allModels: [],
  textModels: [],
  imageModels: [],
  discoveredTextModels: [
    {
      modelId: 'gemini-2.5-pro',
      resourceName: 'gemini-2.5-pro',
      displayName: 'Gemini 2.5 Pro',
      provider: 'gemini',
      supportedActions: ['chat'],
    },
    {
      modelId: 'gpt-4.1',
      resourceName: 'gpt-4.1',
      displayName: 'GPT 4.1',
      provider: 'openai',
      supportedActions: ['chat'],
    },
  ],
  discoveredImageModels: [
    {
      modelId: 'imagen-3',
      resourceName: 'imagen-3',
      displayName: 'Imagen 3',
      provider: 'gemini',
      supportedActions: ['image_generation'],
    },
  ],
};

describe('ConnectorModelsModal', () => {
  it('renders provider models and toggles text and image models', async () => {
    const user = userEvent.setup();
    const onToggleModel = jest.fn();

    render(
      <ConnectorModelsModal
        connector={CONNECTOR}
        modelCatalog={MODEL_CATALOG}
        modelSearchQuery=""
        onSearchChange={jest.fn()}
        onToggleModel={onToggleModel}
        onClose={jest.fn()}
      />
    );

    expect(screen.getByText('Text models')).toBeInTheDocument();
    expect(screen.getByText('Image models')).toBeInTheDocument();
    expect(screen.queryByText('GPT 4.1')).not.toBeInTheDocument();

    await user.click(screen.getByRole('checkbox', { name: /gemini 2\.5 pro/i }));
    await user.click(screen.getByRole('checkbox', { name: /imagen 3/i }));

    expect(onToggleModel).toHaveBeenNthCalledWith(1, 'gemini-2.5-pro', true);
    expect(onToggleModel).toHaveBeenNthCalledWith(2, 'imagen-3', false);
  });

  it('keeps search input delegated to the modal owner', () => {
    const onSearchChange = jest.fn();

    render(
      <ConnectorModelsModal
        connector={CONNECTOR}
        modelCatalog={MODEL_CATALOG}
        modelSearchQuery=""
        onSearchChange={onSearchChange}
        onToggleModel={jest.fn()}
        onClose={jest.fn()}
      />
    );

    fireEvent.change(screen.getByPlaceholderText('Search models by name or ID…'), {
      target: { value: 'pro' },
    });

    expect(onSearchChange).toHaveBeenCalledWith('pro');
  });

  it('shows stored enabled models when the catalog discovered none', () => {
    render(
      <ConnectorModelsModal
        connector={{
          ...CONNECTOR,
          provider: 'cursor',
          name: 'legacy-cursor',
          enabledModels: ['composer-2.5'],
        }}
        modelCatalog={{
          ...MODEL_CATALOG,
          discoveredTextModels: [],
          discoveredImageModels: [],
        }}
        modelSearchQuery=""
        onSearchChange={jest.fn()}
        onToggleModel={jest.fn()}
        onClose={jest.fn()}
      />
    );

    expect(screen.getAllByText('composer-2.5').length).toBeGreaterThan(0);
    expect(screen.getByRole('checkbox', { name: /composer-2\.5/i })).toBeChecked();
    expect(screen.queryByText(/no models have been discovered/i)).not.toBeInTheDocument();
  });

  it('shows a stored image model the provider no longer lists as an image model', () => {
    render(
      <ConnectorModelsModal
        connector={{ ...CONNECTOR, provider: 'openai', enabledModels: ['dall-e-3'] }}
        modelCatalog={{ ...MODEL_CATALOG, discoveredTextModels: [], discoveredImageModels: [] }}
        modelSearchQuery=""
        onSearchChange={jest.fn()}
        onToggleModel={jest.fn()}
        onClose={jest.fn()}
      />
    );

    expect(screen.getByRole('checkbox', { name: /dall-e-3/i })).toBeChecked();
    expect(screen.getByText('Image models')).toBeInTheDocument();
    expect(screen.queryByText('Text models')).not.toBeInTheDocument();
  });

  it('offers only the models the connector lists, and marks an enabled one it does not', async () => {
    const user = userEvent.setup();
    const onToggleModel = jest.fn();
    const listedBy = (modelId: string, connectorId: string) => ({
      modelId,
      resourceName: modelId,
      displayName: modelId,
      provider: 'openai-compatible' as const,
      supportedActions: [],
      capabilities: { text: true, image: false, streaming: true },
      connectorIds: [connectorId],
    });
    render(
      <ConnectorModelsModal
        connector={{
          ...CONNECTOR,
          id: 'other-host',
          provider: 'openai-compatible',
          enabledModels: ['fake-chat'],
        }}
        modelCatalog={{
          ...MODEL_CATALOG,
          discoveredTextModels: [
            listedBy('fake-chat', 'first-host'),
            listedBy('first-only', 'first-host'),
            listedBy('other-a', 'other-host'),
          ],
          discoveredImageModels: [],
        }}
        modelSearchQuery=""
        onSearchChange={jest.fn()}
        onToggleModel={onToggleModel}
        onClose={jest.fn()}
      />
    );

    expect(screen.queryByRole('checkbox', { name: /first-only/ })).not.toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: /other-a/ })).not.toBeChecked();
    expect(screen.getByText("fake-chat · Not in this connector's model list")).toBeInTheDocument();

    const foreign = screen.getByRole('checkbox', { name: /fake-chat/ });
    expect(foreign).toBeChecked();
    await user.click(foreign);

    expect(onToggleModel).toHaveBeenCalledWith('fake-chat', false);
  });
});
