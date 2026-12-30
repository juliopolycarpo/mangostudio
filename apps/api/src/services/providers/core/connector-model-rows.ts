/**
 * Model-aware connector row selection shared by providers whose connectors
 * carry an enabled-models list.
 */

import type { SecretMetadataRow } from '@mangostudio/shared/types';

import { parseStringArray } from '../../../utils/json';

/**
 * Returns the configured rows that may serve `modelName`: those that have it
 * switched on. A connector with every model off serves none. Without a model
 * filter, every configured row qualifies.
 */
export function selectConnectorRowsForModel(
  rows: SecretMetadataRow[],
  modelName?: string
): SecretMetadataRow[] {
  const configuredRows = rows.filter((row) => row.configured);
  if (!modelName) return configuredRows;

  return configuredRows.filter((row) => parseStringArray(row.enabledModels).includes(modelName));
}
