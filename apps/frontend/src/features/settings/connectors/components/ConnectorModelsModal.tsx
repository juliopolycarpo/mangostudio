import type { ModelCatalogResponse, ModelOption } from '@mangostudio/shared/catalog';
import type { Connector } from '@mangostudio/shared/connectors';
import { isImageModelId } from '@mangostudio/shared/utils/model-detection';

import { Button } from '@/components/ui/Button';
import { Dialog } from '@/components/ui/Dialog';
import { EmptyState } from '@/components/ui/EmptyState';
import { Input } from '@/components/ui/Input';
import { settingsMessages } from '@/features/settings/settings-i18n';
import { useI18n } from '@/hooks/use-i18n';
import { formatMessage } from '@/lib/i18n-format';

import { ModelToggleList } from './ModelToggleList';

interface ConnectorModelsModalProps {
  connector: Connector;
  modelCatalog: ModelCatalogResponse;
  modelSearchQuery: string;
  onSearchChange: (query: string) => void;
  onToggleModel: (modelId: string, checked: boolean) => void | Promise<void>;
  onClose: () => void;
}

function tombstoneOption(modelId: string, provider: Connector['provider']): ModelOption {
  const image = isImageModelId(modelId);
  return {
    modelId,
    resourceName: modelId,
    displayName: modelId,
    supportedActions: [],
    provider,
    capabilities: { text: !image, image, streaming: false },
  };
}

/**
 * Discovered models for this connector, plus any enabled ids its own list does
 * not have, so that they can be seen and switched off. Deprecated providers advertise nothing, so without the
 * tombstones the editor would claim the connector has no models at all.
 */
function modelsForConnector(
  discoveredText: ModelOption[],
  discoveredImage: ModelOption[],
  connector: Connector
): { textModels: ModelOption[]; imageModels: ModelOption[]; unlistedModelIds: Set<string> } {
  const known = new Set([...discoveredText, ...discoveredImage].map((model) => model.modelId));
  const tombs = connector.enabledModels
    .filter((modelId) => !known.has(modelId))
    .map((modelId) => tombstoneOption(modelId, connector.provider));
  return {
    textModels: [...discoveredText, ...tombs.filter((model) => model.capabilities?.text)],
    imageModels: [...discoveredImage, ...tombs.filter((model) => model.capabilities?.image)],
    unlistedModelIds: new Set(tombs.map((model) => model.modelId)),
  };
}

export function ConnectorModelsModal({
  connector,
  modelCatalog,
  modelSearchQuery,
  onSearchChange,
  onToggleModel,
  onClose,
}: ConnectorModelsModalProps) {
  const { t } = useI18n(settingsMessages);
  const s = t.settings.connectors;

  const listedHere = (model: ModelOption) =>
    (!model.provider || model.provider === connector.provider) &&
    (!model.connectorIds || model.connectorIds.includes(connector.id));
  const discoveredText = modelCatalog.discoveredTextModels.filter(listedHere);
  const discoveredImage = modelCatalog.discoveredImageModels.filter(listedHere);
  const { textModels, imageModels, unlistedModelIds } = modelsForConnector(
    discoveredText,
    discoveredImage,
    connector
  );

  const query = modelSearchQuery.toLowerCase().trim();
  const filterByQuery = (models: typeof textModels) =>
    query
      ? models.filter(
          (m) =>
            m.displayName.toLowerCase().includes(query) || m.modelId.toLowerCase().includes(query)
        )
      : models;

  const filteredTextModels = filterByQuery(textModels);
  const filteredImageModels = filterByQuery(imageModels);
  const enabledModelIds = new Set(connector.enabledModels);

  return (
    <Dialog
      title={s.modelsModalTitle}
      description={
        <>
          {s.modelsModalDescription} <span className="font-medium text-fg">{connector.name}</span>{' '}
          {s.modelsModalDescriptionSuffix}
        </>
      }
      toolbar={
        <Input
          type="text"
          value={modelSearchQuery}
          onChange={(e) => onSearchChange(e.target.value)}
          placeholder={s.searchModelsPlaceholder}
          aria-label={s.searchModelsPlaceholder}
        />
      }
      onClose={onClose}
      footer={
        <Button variant="primary" onClick={onClose}>
          {s.doneButton}
        </Button>
      }
    >
      <ModelToggleList
        title={s.textModelsLabel}
        models={filteredTextModels}
        enabledModelIds={enabledModelIds}
        unlistedModelIds={unlistedModelIds}
        unlistedNote={s.modelNotListed}
        onToggleModel={onToggleModel}
      />

      <ModelToggleList
        title={s.imageModelsLabel}
        models={filteredImageModels}
        enabledModelIds={enabledModelIds}
        unlistedModelIds={unlistedModelIds}
        unlistedNote={s.modelNotListed}
        onToggleModel={onToggleModel}
      />

      {textModels.length === 0 && imageModels.length === 0 && (
        <EmptyState title={s.noModelsDiscovered} className="min-h-0 py-8" />
      )}
      {(textModels.length > 0 || imageModels.length > 0) &&
        filteredTextModels.length === 0 &&
        filteredImageModels.length === 0 && (
          <EmptyState
            title={formatMessage(t.common.noResultsFor, { query: modelSearchQuery })}
            className="min-h-0 py-8"
          />
        )}
    </Dialog>
  );
}
