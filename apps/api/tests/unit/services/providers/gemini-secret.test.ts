import { afterEach, describe, expect, it, spyOn } from 'bun:test';

import * as database from '../../../../src/db/database';
import {
  GeminiApiKeyMissingError,
  getResolvedGeminiApiKey,
} from '../../../../src/services/providers/gemini/secret';
import { insertTestUser } from '../../../support/factories';

describe('getResolvedGeminiApiKey', () => {
  let getDbSpy: ReturnType<typeof spyOn<typeof database, 'getDb'>> | undefined;

  afterEach(() => {
    getDbSpy?.mockRestore();
    getDbSpy = undefined;
  });

  it('names the missing key when the user has no Gemini connector', async () => {
    const user = await insertTestUser();

    const failure = await getResolvedGeminiApiKey(user.id).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(GeminiApiKeyMissingError);
  });

  it('passes a database error through instead of blaming the key', async () => {
    const databaseError = new Error('database is locked');
    getDbSpy = spyOn(database, 'getDb').mockImplementation(() => {
      throw databaseError;
    });

    const failure = await getResolvedGeminiApiKey('any-user').catch((error: unknown) => error);

    expect(failure).toBe(databaseError);
  });
});
