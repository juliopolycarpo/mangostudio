import { describe, expect, it } from 'bun:test';

import { getDb } from '../../../../src/db/database';
import { environmentRepository } from '../../../../src/modules/environments/infrastructure/environment-repository';
import { insertTestChat, insertTestUser } from '../../../support/factories';

const ENVIRONMENT_ID = 'dev-box';

/** A user with one environment, which `reference` may then point something at. */
async function environmentReferencedBy(reference: (userId: string) => Promise<unknown>) {
  const user = await insertTestUser();
  await environmentRepository.create({
    id: ENVIRONMENT_ID,
    userId: user.id,
    name: 'Dev box',
    transportKind: 'stdio',
    config: {},
    enabled: true,
  });
  await reference(user.id);
  return user.id;
}

async function insertChatOnEnvironment(userId: string): Promise<void> {
  const chat = await insertTestChat(userId);
  await getDb()
    .updateTable('chats')
    .set({ environmentId: ENVIRONMENT_ID })
    .where('id', '=', chat.id)
    .execute();
}

async function insertMcpServerOnEnvironment(userId: string): Promise<void> {
  await getDb()
    .insertInto('mcp_servers')
    .values({
      id: `${userId}-notes`,
      userId,
      name: 'Notes',
      slug: 'notes',
      transport: 'stdio',
      environmentId: ENVIRONMENT_ID,
      command: 'notes-mcp',
      argsJson: '[]',
      envJson: '{}',
      url: null,
      enabled: 1,
      timeoutMs: null,
      createdAt: 1,
      updatedAt: 1,
    })
    .execute();
}

describe('removing an environment', () => {
  it.each([
    ['a chat', insertChatOnEnvironment],
    ['an MCP server', insertMcpServerOnEnvironment],
  ])('is refused by the preflight and by the delete while %s uses it', async (_label, insert) => {
    const userId = await environmentReferencedBy(insert);

    expect(await environmentRepository.removable(userId, ENVIRONMENT_ID)).toBe('referenced');
    expect(await environmentRepository.remove(userId, ENVIRONMENT_ID)).toBe('referenced');
    expect(await environmentRepository.find(userId, ENVIRONMENT_ID)).not.toBeNull();
  });

  it('is allowed when nothing uses it, and reports it missing afterwards', async () => {
    const userId = await environmentReferencedBy(() => Promise.resolve());

    expect(await environmentRepository.removable(userId, ENVIRONMENT_ID)).toBe('ok');
    expect(await environmentRepository.remove(userId, ENVIRONMENT_ID)).toBe('removed');
    expect(await environmentRepository.removable(userId, ENVIRONMENT_ID)).toBe('missing');
    expect(await environmentRepository.remove(userId, ENVIRONMENT_ID)).toBe('missing');
  });
});
