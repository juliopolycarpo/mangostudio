import { describe, expect, it } from 'bun:test';

import {
  describeRuntimeWork,
  readRuntimeWork,
} from '../../../../src/modules/environments/application/runtime-work';
import { registerActiveTurn } from '../../../../src/modules/generation/application/active-turn-registry';
import { insertTestChat, insertTestUser } from '../../../support/factories';

describe('readRuntimeWork', () => {
  it("counts the user's running replies on that environment only", async () => {
    const user = await insertTestUser();
    const other = await insertTestUser();
    const chats = [
      { owner: user, chat: await insertTestChat(user.id, { environmentId: 'build-box' }) },
      { owner: user, chat: await insertTestChat(user.id, { environmentId: 'local' }) },
      { owner: other, chat: await insertTestChat(other.id, { environmentId: 'build-box' }) },
    ];
    const releases = chats.map(({ owner, chat }) =>
      registerActiveTurn(`reply-of-${chat.id}`, {
        userId: owner.id,
        chatId: chat.id,
        abort: () => undefined,
      })
    );
    try {
      expect(await readRuntimeWork(user.id, 'build-box')).toEqual({
        replies: 1,
        terminals: 0,
        installs: 0,
      });
    } finally {
      for (const release of releases) release();
    }
    expect(await readRuntimeWork(user.id, 'build-box')).toEqual({
      replies: 0,
      terminals: 0,
      installs: 0,
    });
  });
});

describe('describeRuntimeWork', () => {
  it('names each kind of work, and nothing when there is none', () => {
    expect(describeRuntimeWork({ replies: 1, terminals: 2, installs: 1 })).toBe(
      '1 running reply, 2 open terminals, 1 tool install'
    );
    expect(describeRuntimeWork({ replies: 0, terminals: 0, installs: 0 })).toBeNull();
  });
});
