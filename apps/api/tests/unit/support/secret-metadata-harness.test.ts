/**
 * The in-memory table is only worth trusting while it answers like the real one, so each step runs
 * against both and compares them.
 */

import { afterEach, beforeAll, describe, expect, it } from 'bun:test';

import { getDb } from '../../../src/db/database';
import {
  deleteSecretMetadata,
  listConfigFileSecretNames,
  listSecretMetadata,
  type SecretMetadataInput,
  upsertSecretMetadata,
} from '../../../src/services/secret-store/metadata';
import { ensureTestUsers, makeTestIdentity } from '../../support/factories';
import { createMetadataHarness } from '../../support/mocks/secret-metadata-harness';

const OWNER = makeTestIdentity('secret-metadata-owner', 'Metadata Owner');
const OTHER = makeTestIdentity('secret-metadata-other', 'Metadata Other');
/** Not a real provider, so no other suite's rows are in the way. */
const PROVIDER = 'secret-metadata-harness';

const COMPLETE: SecretMetadataInput = {
  id: `${OWNER.id}-complete`,
  name: 'complete',
  provider: PROVIDER,
  configured: true,
  source: 'config-file',
  maskedSuffix: '****1234',
  updatedAt: 1,
  lastValidatedAt: 2,
  lastValidationError: 'rejected',
  enabledModels: ['model-a'],
  userId: OWNER.id,
  baseUrl: 'https://example.test',
  organizationId: 'org_1',
  projectId: 'proj_1',
};
const MINIMAL: SecretMetadataInput = {
  id: `${OTHER.id}-minimal`,
  name: 'minimal',
  provider: PROVIDER,
  configured: false,
  source: 'bun-secrets',
  updatedAt: 3,
  enabledModels: [],
  userId: OTHER.id,
};
const SHARED: SecretMetadataInput = {
  ...MINIMAL,
  id: `${OWNER.id}-shared`,
  name: 'shared',
  source: 'config-file',
  userId: null,
};

type Harness = ReturnType<typeof createMetadataHarness>;

async function upsertBoth(harness: Harness, input: SecretMetadataInput): Promise<void> {
  await harness.upsertMetadata(input);
  await upsertSecretMetadata(input);
}

async function expectSameAnswers(harness: Harness): Promise<void> {
  for (const { id } of [OWNER, OTHER]) {
    const byId = (left: { id: string }, right: { id: string }) => left.id.localeCompare(right.id);
    expect((await harness.listMetadata(PROVIDER, id)).sort(byId)).toEqual(
      (await listSecretMetadata(PROVIDER, id)).sort(byId)
    );
  }
  expect((await harness.listConfigFileNames(PROVIDER)).sort()).toEqual(
    (await listConfigFileSecretNames(PROVIDER)).sort()
  );
}

beforeAll(() => ensureTestUsers(OWNER, OTHER));

afterEach(async () => {
  await getDb().deleteFrom('secret_metadata').where('provider', '=', PROVIDER).execute();
});

describe('createMetadataHarness', () => {
  it('maps and scopes rows like the secret_metadata table', async () => {
    const harness = createMetadataHarness();
    for (const input of [COMPLETE, MINIMAL, SHARED]) await upsertBoth(harness, input);

    expect(await harness.listMetadata(PROVIDER, OWNER.id)).toHaveLength(2);
    await expectSameAnswers(harness);
  });

  it('replaces a row on update, clearing the columns the input leaves out', async () => {
    const harness = createMetadataHarness();
    await upsertBoth(harness, COMPLETE);
    await upsertBoth(harness, { ...MINIMAL, id: COMPLETE.id, provider: 'ignored-on-update' });

    expect(harness.getRows()).toHaveLength(1);
    expect(harness.getRows()[0]).toMatchObject({ organizationId: null, projectId: null });
    await expectSameAnswers(harness);
  });

  it('deletes only what the user may see', async () => {
    const harness = createMetadataHarness();
    for (const input of [COMPLETE, MINIMAL, SHARED]) await upsertBoth(harness, input);

    for (const { id } of [COMPLETE, MINIMAL, SHARED]) {
      await harness.deleteMetadata(id, OWNER.id);
      await deleteSecretMetadata(id, OWNER.id);
    }

    expect(harness.getRows().map(({ id }) => id)).toEqual([MINIMAL.id]);
    await expectSameAnswers(harness);
  });
});
