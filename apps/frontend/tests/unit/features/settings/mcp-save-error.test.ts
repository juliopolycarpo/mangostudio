import { describe, expect, it } from 'bun:test';

import { en, ptBR } from '@mangostudio/shared/i18n';

import { mcpSaveErrorMessage } from '../../../../src/features/settings/mcp/lib/save-error';
import { ApiError } from '../../../../src/lib/utils';

describe('mcpSaveErrorMessage', () => {
  it('says in the reader language that a refused secret saved nothing', () => {
    const refused = new ApiError({ error: 'untranslated', code: 'SECRET_NOT_STORED' });

    expect(mcpSaveErrorMessage(refused, en.settings.mcp, 'Failed')).toStartWith(
      'Nothing was saved'
    );
    expect(mcpSaveErrorMessage(refused, ptBR.settings.mcp, 'Falhou')).toStartWith('Nada foi salvo');
  });

  it('keeps what the hub said about any other refusal', () => {
    const taken = new ApiError({ error: 'The slug is taken.', code: 'CONFLICT' });

    expect(mcpSaveErrorMessage(taken, en.settings.mcp, 'Failed')).toBe('The slug is taken.');
    expect(mcpSaveErrorMessage(new Error('offline'), en.settings.mcp, 'Failed')).toBe('Failed');
  });
});
