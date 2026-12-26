/**
 * Hook: model enable/disable state, search/filter, and save.
 *
 * The dialog reads its connector from the live list, so a switch made elsewhere
 * shows while it is open, and each save names only the model switched here.
 */

import type { Connector } from '@mangostudio/shared/connectors';
import { useState } from 'react';

import { updateConnectorModels } from '../api';
import { withModelSwitched } from '../lib/model-switches';
import type { useConnectors } from './use-connectors';

/** A switch the hub has not answered yet; the list still has the old value. */
interface PendingSwitch {
  readonly connectorId: string;
  readonly modelId: string;
  readonly enabled: boolean;
}

export function useModelSelection(
  {
    connectors,
    reload: reloadConnectors,
    recordModelSwitch,
  }: Pick<ReturnType<typeof useConnectors>, 'connectors' | 'reload' | 'recordModelSwitch'>,
  reloadModelCatalog: () => Promise<void>,
  onToggleError: (err: unknown) => void
) {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [pending, setPending] = useState<readonly PendingSwitch[]>([]);
  const [modelSearchQuery, setModelSearchQuery] = useState('');

  const listed = connectors.find((connector) => connector.id === selectedId);
  const selectedConnector = listed
    ? {
        ...listed,
        enabledModels: pending
          .filter(({ connectorId }) => connectorId === listed.id)
          .reduce(
            (models, { modelId, enabled }) => withModelSwitched(models, modelId, enabled),
            listed.enabledModels
          ),
      }
    : null;

  const openModals = ({ id }: Pick<Connector, 'id'>) => {
    setSelectedId(id);
    setModelSearchQuery('');
  };

  const closeModal = () => setSelectedId(null);

  const handleToggleModel = async (modelId: string, enabled: boolean) => {
    if (!selectedId) return;
    const change: PendingSwitch = { connectorId: selectedId, modelId, enabled };
    const settle = () => setPending((all) => all.filter((entry) => entry !== change));
    setPending((all) => [...all, change]);

    try {
      await updateConnectorModels(change.connectorId, { modelId, enabled });
    } catch (err) {
      settle();
      onToggleError(err);
      return;
    }

    // Stored: the list takes it at once, so a failed reload does not undo it on screen.
    recordModelSwitch(change.connectorId, modelId, enabled);
    settle();
    try {
      await reloadConnectors();
      await reloadModelCatalog();
    } catch (err) {
      onToggleError(err);
    }
  };

  return {
    selectedConnector,
    modelSearchQuery,
    setModelSearchQuery,
    openModals,
    closeModal,
    handleToggleModel,
  };
}
