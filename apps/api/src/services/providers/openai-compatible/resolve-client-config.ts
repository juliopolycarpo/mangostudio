import type { SecretMetadataRow } from '@mangostudio/shared/types';

import { selectConnectorRowsForModel } from '../core/connector-model-rows';

export interface CompatibleClientConfig {
  apiKey: string;
  baseUrl: string;
}

export type ResolveCompatibleSecretValue = (row: SecretMetadataRow) => Promise<string | null>;

/** Resolves the connector with a baseUrl that best matches the requested model. */
export async function resolveCompatibleClientConfig(
  rows: SecretMetadataRow[],
  resolveSecretValue: ResolveCompatibleSecretValue,
  modelName?: string
): Promise<CompatibleClientConfig> {
  for (const row of selectConnectorRowsForModel(rows, modelName)) {
    if (!row.baseUrl) continue;

    const apiKey = await resolveSecretValue(row);
    if (apiKey) return { apiKey, baseUrl: row.baseUrl };
  }

  throw new Error(
    'No openai-compatible connector with a valid baseUrl is configured for this model.'
  );
}
