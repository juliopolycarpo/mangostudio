import { describe, expect, it } from 'bun:test';

import { getDb } from '../../../../src/db/database';
import {
  listOtherChatBindings,
  listOtherChatWorkdirs,
} from '../../../../src/modules/chats/infrastructure/chat-repository';
import { insertTestChat, insertTestUser } from '../../../support/factories';

describe('listOtherChatWorkdirs', () => {
  it('returns the stored workdirs of one user on one machine, minus the excluded chat', async () => {
    const owner = await insertTestUser();
    const other = await insertTestUser();

    const caller = await insertTestChat(owner.id, { environmentId: 'devbox', workdir: '/repo' });
    await insertTestChat(owner.id, {
      title: 'sibling',
      environmentId: 'devbox',
      workdir: '/work/feature/',
    });
    await insertTestChat(owner.id, {
      title: 'subdir',
      environmentId: 'devbox',
      workdir: '/work/feature/pkg',
    });
    await insertTestChat(owner.id, {
      title: 'other machine',
      environmentId: 'laptop',
      workdir: '/work/other',
    });
    await insertTestChat(owner.id, { title: 'unbound', environmentId: 'devbox' });
    await insertTestChat(other.id, {
      title: 'foreign',
      environmentId: 'devbox',
      workdir: '/work/foreign',
    });

    const workdirs = await listOtherChatWorkdirs(owner.id, 'devbox', caller.id, getDb());

    // Verbatim: comparing them is the target machine's rule, not the database's.
    expect([...workdirs].sort()).toEqual(['/work/feature/', '/work/feature/pkg']);
  });
});

describe('listOtherChatBindings', () => {
  it('returns id and stored workdir for one user on one machine, minus the excluded chat', async () => {
    const owner = await insertTestUser();
    const other = await insertTestUser();

    const caller = await insertTestChat(owner.id, { environmentId: 'devbox', workdir: '/repo' });
    const sibling = await insertTestChat(owner.id, {
      environmentId: 'devbox',
      workdir: '/Repo-Alias/',
    });
    const subdir = await insertTestChat(owner.id, {
      environmentId: 'devbox',
      workdir: '/repo/pkg',
    });
    await insertTestChat(owner.id, {
      title: 'other machine',
      environmentId: 'laptop',
      workdir: '/repo',
    });
    await insertTestChat(owner.id, { title: 'unbound', environmentId: 'devbox' });
    await insertTestChat(other.id, { title: 'foreign', environmentId: 'devbox', workdir: '/repo' });

    const bindings = await listOtherChatBindings(owner.id, 'devbox', caller.id, getDb());

    // Verbatim and unfiltered by path: matching is the target machine's rule.
    expect([...bindings].sort((left, right) => left.workdir.localeCompare(right.workdir))).toEqual(
      [
        { chatId: sibling.id, workdir: '/Repo-Alias/' },
        { chatId: subdir.id, workdir: '/repo/pkg' },
      ].sort((left, right) => left.workdir.localeCompare(right.workdir))
    );
  });
});
