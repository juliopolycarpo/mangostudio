import { expect, it } from 'bun:test';

import { useMigrationDatabase } from '../../support/migration-database';

const replay = useMigrationDatabase({ from: '060_product_operations' });

it('removes orphan toolchains and preserves owned selections and virtual Local', async () => {
  await replay.db
    .insertInto('environments')
    .values({
      userId: 'owner',
      id: 'box',
      name: 'Box',
      transportKind: 'stdio',
      configJson: '{}',
      enabled: 1,
      allowInstalls: 0,
      createdAt: 1,
      updatedAt: 1,
    })
    .execute();
  await replay.db
    .insertInto('environment_toolchains')
    .values(
      [
        { userId: 'owner', environmentId: 'box' },
        { userId: 'owner', environmentId: 'deleted-box' },
        { userId: 'other', environmentId: 'box' },
        { userId: 'other', environmentId: 'local' },
      ].map((key) => ({ ...key, nodeSelection: '/opt/node', bunSelection: 'auto', updatedAt: 1 }))
    )
    .execute();

  await replay.migrateTo('061_remove_orphan_environment_toolchains');

  expect(
    await replay.db
      .selectFrom('environment_toolchains')
      .select(['userId', 'environmentId', 'nodeSelection'])
      .orderBy('environmentId')
      .execute()
  ).toEqual([
    { userId: 'owner', environmentId: 'box', nodeSelection: '/opt/node' },
    { userId: 'other', environmentId: 'local', nodeSelection: '/opt/node' },
  ]);
});
