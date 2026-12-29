/* global console */

import type { ModelCatalogResponse } from '@mangostudio/shared/catalog';
import type { Connector } from '@mangostudio/shared/connectors';
import { ERROR_CODES } from '@mangostudio/shared/errors';
import { useState } from 'react';

import { SettingsPage } from '@/components/settings/SettingsPage';
import { SettingsLoadError, SettingsLoading } from '@/components/settings/SettingsStates';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import { useToast } from '@/components/ui/Toast';
import { settingsMessages } from '@/features/settings/settings-i18n';
import { useI18n } from '@/hooks/use-i18n';
import { formatMessage } from '@/lib/i18n-format';
import { secretsLeftMessage } from '@/lib/secrets-left-message';
import { ApiError, resolveApiErrorMessage } from '@/lib/utils';

import { deleteConnector } from './api';
import { AddConnectorModal } from './components/AddConnectorModal';
import { ConnectorList } from './components/ConnectorList';
import { ConnectorModelsModal } from './components/ConnectorModelsModal';
import { useChatGptUsageAlerts } from './hooks/use-chatgpt-usage-alerts';
import { useConnectorForm } from './hooks/use-connector-form';
import { useConnectors } from './hooks/use-connectors';
import { useModelSelection } from './hooks/use-model-selection';
import { isReadOnlySharedConnector } from './lib/shared-connector';

interface ConnectorsSettingsProps {
  modelCatalog: ModelCatalogResponse;
  reloadModelCatalog: () => Promise<void>;
}

export function ConnectorsSettings({ modelCatalog, reloadModelCatalog }: ConnectorsSettingsProps) {
  const { t } = useI18n(settingsMessages);
  const { toast } = useToast();
  const s = t.settings.connectors;

  const connectorList = useConnectors();
  const { connectors, status, reload: reloadConnectors } = connectorList;
  const usageAlerts = useChatGptUsageAlerts(connectors);
  const [isAddModalOpen, setIsAddModalOpen] = useState(false);
  const [connectorToDelete, setConnectorToDelete] = useState<Connector | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);

  /**
   * A new connector starts with every model off, because some providers list hundreds and
   * bill each call: the person chooses. So the choice is offered right after adding.
   */
  const handleAdded = async (connectorId: string | undefined) => {
    setIsAddModalOpen(false);
    toast(s.addSuccess, 'success');
    const added = (await reloadConnectors()).find((c) => c.id === connectorId);
    await reloadModelCatalog();
    if (added) modelSelection.openModals(added);
  };

  const connectorForm = useConnectorForm({
    errorRequired: s.errorRequired,
    baseUrlRequired: s.baseUrlRequired,
    addError: s.failedToAdd,
    keyCheckErrors: s.keyCheckErrors,
    onSuccess: handleAdded,
  });

  const modelSelection = useModelSelection(connectorList, reloadModelCatalog, (err) => {
    console.error('[connectors] Failed to update models', err);
    toast(resolveApiErrorMessage(err, s.failedToUpdateModels), 'error');
  });

  const handleDeleteConnector = async (id: string) => {
    const connector = connectors.find((c) => c.id === id);
    if (connector && isReadOnlySharedConnector(connector)) {
      toast(s.sharedDeleteBlocked, 'error');
      setConnectorToDelete(null);
      return;
    }

    setIsDeleting(true);
    try {
      const { secretsLeft } = await deleteConnector(id);
      await reloadModelCatalog();
      if (secretsLeft) toast(secretsLeftMessage(secretsLeft, s.secretsLeft), 'error');
      else toast(s.deleteSuccess, 'success');
    } catch (err) {
      console.error(err);
      const keyNotRemoved =
        err instanceof ApiError && err.code === ERROR_CODES.CONNECTOR_KEY_NOT_REMOVED;
      const file = connector?.source === 'environment' ? '.env' : 'config.toml';
      toast(
        keyNotRemoved
          ? formatMessage(s.keyNotRemoved, { file })
          : resolveApiErrorMessage(err, s.failedToDelete),
        'error'
      );
    } finally {
      await reloadConnectors();
      setConnectorToDelete(null);
      setIsDeleting(false);
    }
  };

  if (status !== 'ready') {
    return (
      <SettingsPage title={s.title} description={s.description}>
        {status === 'loading' ? (
          <SettingsLoading shape="card" />
        ) : (
          <SettingsLoadError message={s.loadError} onRetry={() => void reloadConnectors()} />
        )}
      </SettingsPage>
    );
  }

  return (
    <>
      <ConnectorList
        connectors={connectors}
        alertThreshold={usageAlerts.threshold}
        onAlertThresholdChange={usageAlerts.updateThreshold}
        onAddConnector={() => setIsAddModalOpen(true)}
        onConfigureConnector={modelSelection.openModals}
        onReauthenticatedConnector={async () => {
          toast(s.chatgptReconnectSuccess, 'success');
          await reloadConnectors();
          await reloadModelCatalog();
        }}
        onDeleteConnector={(c) => {
          if (isReadOnlySharedConnector(c)) {
            toast(s.sharedDeleteBlocked, 'error');
            return;
          }
          setConnectorToDelete(c);
        }}
      />

      {isAddModalOpen && (
        <AddConnectorModal
          form={connectorForm.form}
          setForm={connectorForm.setForm}
          isSaving={connectorForm.isSaving}
          formError={connectorForm.formError}
          showKey={connectorForm.showKey}
          setShowKey={connectorForm.setShowKey}
          onSubmit={() => void connectorForm.submit()}
          onOAuthSuccess={async (connectorId) => {
            connectorForm.reset();
            await handleAdded(connectorId);
          }}
          onClose={() => {
            setIsAddModalOpen(false);
            connectorForm.reset();
          }}
        />
      )}

      {modelSelection.selectedConnector && (
        <ConnectorModelsModal
          connector={modelSelection.selectedConnector}
          modelCatalog={modelCatalog}
          modelSearchQuery={modelSelection.modelSearchQuery}
          onSearchChange={modelSelection.setModelSearchQuery}
          onToggleModel={modelSelection.handleToggleModel}
          onClose={modelSelection.closeModal}
        />
      )}

      {connectorToDelete && (
        <ConfirmDialog
          title={s.deleteTitle}
          description={s.deleteConfirm}
          entityName={connectorToDelete.name}
          confirmLabel={s.deleteConnector}
          cancelLabel={s.cancelButton}
          isPending={isDeleting}
          onConfirm={() => void handleDeleteConnector(connectorToDelete.id)}
          onCancel={() => setConnectorToDelete(null)}
        />
      )}
    </>
  );
}
