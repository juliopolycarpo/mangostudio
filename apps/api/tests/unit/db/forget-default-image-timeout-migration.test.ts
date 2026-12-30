import { expect, it } from 'bun:test';

import { useMigrationDatabase } from '../../support/migration-database';

const replay = useMigrationDatabase({ from: '076_file_checkpoint_owner' });

it('forgets only the stored image limit that equals the old default', async () => {
  const rows = [
    ['carried-default', 'generate_image', '{"defaultModel":"gpt-image","timeoutSeconds":30}'],
    ['chosen-limit', 'generate_image', '{"timeoutSeconds":120}'],
    ['damaged-json', 'generate_image', '{"timeoutSeconds":30'],
    ['other-tool', 'bash', '{"timeoutSeconds":30}'],
  ] as const;
  await replay.db
    .insertInto('user_tool_settings')
    .values(
      rows.map(([userId, toolName, parametersJson]) => ({
        id: userId,
        userId,
        toolName,
        enabled: 1,
        parametersJson,
        createdAt: 1,
        updatedAt: 1,
      }))
    )
    .execute();

  await replay.migrateTo('077_forget_default_image_timeout');

  expect(
    await replay.db
      .selectFrom('user_tool_settings')
      .select(['userId', 'parametersJson'])
      .orderBy('userId')
      .execute()
  ).toEqual([
    { userId: 'carried-default', parametersJson: '{"defaultModel":"gpt-image"}' },
    { userId: 'chosen-limit', parametersJson: '{"timeoutSeconds":120}' },
    { userId: 'damaged-json', parametersJson: '{"timeoutSeconds":30' },
    { userId: 'other-tool', parametersJson: '{"timeoutSeconds":30}' },
  ]);
});
