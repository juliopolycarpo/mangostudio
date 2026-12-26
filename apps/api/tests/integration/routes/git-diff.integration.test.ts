import { afterEach, describe, expect, it } from 'bun:test';
import { realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { type GitDiffResponse, GitDiffResponseSchema, parseGitDiff } from '@mangostudio/shared/git';
import Value from 'typebox/value';

import { gitRoutes } from '../../../src/modules/git/http/git-routes';
import { insertTestChat, insertTestUser } from '../../support/factories';
import { initFixtureRepository, runFixtureGit } from '../../support/git-repository';
import { createAuthenticatedApiTestApp } from '../../support/harness/create-api-test-app';
import { useFixtureDirs } from '../../support/remove-fixture-dir';

const hasGit = Bun.which('git') !== null;
const GIT_DIFF_TIMEOUT_MS = 30_000;
let restoreAuth: (() => void) | null = null;

afterEach(() => {
  restoreAuth?.();
  restoreAuth = null;
});

const makeFixtureDir = useFixtureDirs('git-diff');

async function createRepo(files: Record<string, string | Uint8Array>): Promise<string> {
  const path = await realpath(makeFixtureDir('mango-git-diff-'));
  await initFixtureRepository(path, { branch: 'main', files });
  return path;
}

async function commitAll(workdir: string, message: string): Promise<void> {
  await runFixtureGit(workdir, ['add', '-A']);
  await runFixtureGit(workdir, ['commit', '-m', message]);
}

/** A Git route reader for a chat bound to `workdir`, checking the diff contract. */
async function diffReader(workdir: string) {
  const user = await insertTestUser();
  const chat = await insertTestChat(user.id, { workdir });
  const authenticated = createAuthenticatedApiTestApp(user, gitRoutes);
  restoreAuth = authenticated.restore;
  return async (query: Record<string, string>): Promise<GitDiffResponse> => {
    const url = new URL('http://localhost/git/diff');
    for (const [key, value] of Object.entries({ chatId: chat.id, ...query })) {
      url.searchParams.set(key, value);
    }
    const response = await authenticated.app.handle(new Request(url.toString()));
    const body = (await response.json()) as GitDiffResponse;
    expect(response.status, `(diff ${query.path}): ${JSON.stringify(body)}`).toBe(200);
    expect(Value.Check(GitDiffResponseSchema, body)).toBe(true);
    return body;
  };
}

/** The changed lines of a diff as the panel reads them, `+`/`-` prefixed. */
function changedLines(diff: string): string[] {
  return parseGitDiff(diff).flatMap((hunk) =>
    hunk.lines
      .filter((line) => line.type === 'addition' || line.type === 'deletion')
      .map((line) => `${line.type === 'addition' ? '+' : '-'}${line.content}`)
  );
}

describe('Git diff route: conflicted files', () => {
  it.skipIf(!hasGit)(
    'shows the conflict of every kind of unmerged path',
    async () => {
      const workdir = await createRepo({
        'both.txt': 'a\nb\nc\n',
        'their-delete.txt': 'base\n',
        'our-delete.txt': 'base\n',
        'image.bin': Uint8Array.of(0, 1, 2),
        'renamed.txt': 'one\ntwo\nthree\nfour\n',
      });
      await runFixtureGit(workdir, ['switch', '-c', 'other']);
      await writeFile(join(workdir, 'both.txt'), 'a\n@@ -9 +9 @@\nc\n');
      await writeFile(join(workdir, 'their-delete.txt'), 'changed here\n');
      await runFixtureGit(workdir, ['rm', '-q', 'our-delete.txt']);
      await writeFile(join(workdir, 'our-delete.txt'), 'changed there\n');
      await writeFile(join(workdir, 'image.bin'), Uint8Array.of(0, 1, 3));
      await writeFile(join(workdir, 'added.txt'), 'theirs\n');
      await runFixtureGit(workdir, ['mv', 'renamed.txt', 'their-name.txt']);
      await commitAll(workdir, 'other');
      await runFixtureGit(workdir, ['switch', 'main']);
      await writeFile(join(workdir, 'both.txt'), 'a\nOURS\nc\n');
      await runFixtureGit(workdir, ['rm', '-q', 'their-delete.txt']);
      await writeFile(join(workdir, 'their-delete.txt'), 'base\n');
      await writeFile(join(workdir, 'image.bin'), Uint8Array.of(0, 1, 4));
      await writeFile(join(workdir, 'added.txt'), 'ours\n');
      await runFixtureGit(workdir, ['mv', 'renamed.txt', 'our-name.txt']);
      await commitAll(workdir, 'ours');
      // "their-delete" is deleted by the side being merged; "our-delete" by HEAD.
      await runFixtureGit(workdir, ['switch', 'other']);
      await runFixtureGit(workdir, ['rm', '-q', 'their-delete.txt']);
      await writeFile(join(workdir, 'our-delete.txt'), 'changed there\n');
      await commitAll(workdir, 'delete theirs');
      await runFixtureGit(workdir, ['switch', 'main']);
      await writeFile(join(workdir, 'their-delete.txt'), 'changed here\n');
      await runFixtureGit(workdir, ['rm', '-q', 'our-delete.txt']);
      await commitAll(workdir, 'delete ours');
      await expect(runFixtureGit(workdir, ['merge', 'other'])).rejects.toThrow('received 1');
      const diffOf = await diffReader(workdir);

      const both = await diffOf({ path: 'both.txt' });
      expect(both.conflict).toBe('both-modified');
      expect(changedLines(both.diff)).toEqual([
        '+<<<<<<< HEAD',
        '+=======',
        '+@@ -9 +9 @@',
        '+>>>>>>> other',
      ]);

      const added = await diffOf({ path: 'added.txt' });
      expect(added.conflict).toBe('both-added');
      expect(changedLines(added.diff)).toContain('+theirs');

      expect(await diffOf({ path: 'their-delete.txt' })).toMatchObject({
        conflict: 'deleted-by-them',
        diff: expect.any(String),
      });
      expect(await diffOf({ path: 'our-delete.txt' })).toMatchObject({
        conflict: 'deleted-by-us',
      });
      // Git leaves HEAD's bytes on disk, so only the conflict says the file is binary.
      expect(await diffOf({ path: 'image.bin' })).toMatchObject({
        conflict: 'both-modified',
        binary: true,
      });
      expect((await diffOf({ path: 'renamed.txt' })).conflict).toBe('both-deleted');
      expect((await diffOf({ path: 'our-name.txt' })).conflict).toBe('added-by-us');
      expect((await diffOf({ path: 'their-name.txt' })).conflict).toBe('added-by-them');

      // Edits made while resolving stay visible, also without a HEAD version.
      await writeFile(join(workdir, 'our-delete.txt'), 'resolved by hand\n');
      expect(changedLines((await diffOf({ path: 'our-delete.txt' })).diff)).toEqual([
        '-changed there',
        '+resolved by hand',
      ]);
    },
    GIT_DIFF_TIMEOUT_MS
  );
});
