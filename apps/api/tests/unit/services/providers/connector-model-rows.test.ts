import { describe, expect, it } from 'bun:test';

import type { SecretMetadataRow } from '@mangostudio/shared/types';

import { selectConnectorRowsForModel } from '../../../../src/services/providers/core/connector-model-rows';

function row(id: string, enabledModels: string[], configured = 1): SecretMetadataRow {
  return { id, configured, enabledModels: JSON.stringify(enabledModels) } as SecretMetadataRow;
}

const ids = (rows: SecretMetadataRow[]) => rows.map((selected) => selected.id);

describe('selectConnectorRowsForModel', () => {
  const rows = [row('none', []), row('other', ['b']), row('on', ['a']), row('broken', ['a'], 0)];

  it('takes only the configured connectors that have the model on', () => {
    expect(ids(selectConnectorRowsForModel(rows, 'a'))).toEqual(['on']);
  });

  it('takes none for a model switched off everywhere', () => {
    expect(ids(selectConnectorRowsForModel(rows, 'c'))).toEqual([]);
  });

  it('takes every configured connector when no model is named', () => {
    expect(ids(selectConnectorRowsForModel(rows))).toEqual(['none', 'other', 'on']);
  });
});
