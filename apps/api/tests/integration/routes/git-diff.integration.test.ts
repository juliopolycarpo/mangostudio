import { afterEach, describe, expect, it } from 'bun:test';
import { realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import {
  GitCommitDetailsResponseSchema,
  GitDiffResponseSchema,
  GitHistoryResponseSchema,
  parseGitDiff,
} from '@mangostudio/shared/git';
import type { Static, TSchema } from 'typebox';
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

/** Reads the Git routes of a chat bound to `workdir`, checking each response contract. */
async function gitReader(workdir: string) {
  const user = await insertTestUser();
  const chat = await insertTestChat(user.id, { workdir });
  const authenticated = createAuthenticatedApiTestApp(user, gitRoutes);
  restoreAuth = authenticated.restore;
  async function read<Schema extends TSchema>(
    route: 'diff' | 'commit' | 'history',
    schema: Schema,
    query: Record<string, string>
  ): Promise<Static<Schema>> {
    const url = new URL(`http://localhost/git/${route}`);
    for (const [key, value] of Object.entries({ chatId: chat.id, ...query })) {
      url.searchParams.set(key, value);
    }
    const response = await authenticated.app.handle(new Request(url.toString()));
    const body: unknown = await response.json();
    const failure = `(${route} ${JSON.stringify(query)}): ${JSON.stringify(body)}`;
    expect(response.status, failure).toBe(200);
    expect(Value.Check(schema, body), failure).toBe(true);
    return body as Static<Schema>;
  }
  return {
    diff: (query: Record<string, string>) => read('diff', GitDiffResponseSchema, query),
    commit: (hash: string) => read('commit', GitCommitDetailsResponseSchema, { hash }),
    history: () => read('history', GitHistoryResponseSchema, {}),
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
      const { diff: diffOf } = await gitReader(workdir);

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

describe('Git history and commit routes: merge commits', () => {
  it.skipIf(!hasGit)(
    'counts and lists what each merge brought into the branch',
    async () => {
      const workdir = await createRepo({ 'base.txt': 'base\n', 'shared.txt': 'base\n' });
      // The user's own settings must not redefine `-m` or hide the root commit.
      await runFixtureGit(workdir, ['config', 'log.diffMerges', 'cc']);
      await runFixtureGit(workdir, ['config', 'log.showRoot', 'false']);
      await runFixtureGit(workdir, ['switch', '-c', 'feature']);
      await writeFile(join(workdir, 'feature.txt'), 'one\ntwo\n');
      await writeFile(join(workdir, 'shared.txt'), 'feature\n');
      await commitAll(workdir, 'feature');
      await runFixtureGit(workdir, ['switch', 'main']);
      await writeFile(join(workdir, 'main.txt'), 'main\n');
      await writeFile(join(workdir, 'shared.txt'), 'main\n');
      await commitAll(workdir, 'main work');
      await expect(runFixtureGit(workdir, ['merge', 'feature'])).rejects.toThrow('received 1');
      await writeFile(join(workdir, 'shared.txt'), 'both\n');
      await commitAll(workdir, 'resolved merge');
      await runFixtureGit(workdir, ['switch', '-c', 'side']);
      await writeFile(join(workdir, 'side.txt'), 'side\n');
      await commitAll(workdir, 'side work');
      await runFixtureGit(workdir, ['switch', 'main']);
      await runFixtureGit(workdir, ['merge', '--no-ff', '-m', 'clean merge', 'side']);
      await runFixtureGit(workdir, ['commit', '--allow-empty', '-m', 'empty']);
      await runFixtureGit(workdir, ['switch', '-c', 'ignored']);
      await writeFile(join(workdir, 'ignored.txt'), 'ignored\n');
      await commitAll(workdir, 'ignored work');
      await runFixtureGit(workdir, ['switch', 'main']);
      await runFixtureGit(workdir, ['merge', '-s', 'ours', '-m', 'ours merge', 'ignored']);
      const reader = await gitReader(workdir);

      const { commits } = await reader.history();
      const totals = Object.fromEntries(
        commits.map((commit) => [
          commit.subject,
          [commit.changedFiles, commit.additions, commit.deletions],
        ])
      );
      expect(totals).toEqual({
        initial: [2, 2, 0],
        feature: [2, 3, 1],
        'main work': [2, 2, 1],
        'resolved merge': [2, 3, 1],
        'side work': [1, 1, 0],
        'clean merge': [1, 1, 0],
        empty: [0, 0, 0],
        'ignored work': [1, 1, 0],
        'ours merge': [0, 0, 0],
      });

      for (const commit of commits) {
        const details = await reader.commit(commit.hash);
        expect(
          [details.commit.changedFiles, details.commit.additions, details.commit.deletions],
          `(details of ${commit.subject}): expected the totals the history lists`
        ).toEqual(totals[commit.subject]);
      }

      const merge = commits.find((commit) => commit.subject === 'resolved merge');
      const hash = merge?.hash ?? '';
      expect((await reader.commit(hash)).files.map((file) => file.path)).toEqual([
        'feature.txt',
        'shared.txt',
      ]);
      expect(changedLines((await reader.diff({ path: 'shared.txt', commit: hash })).diff)).toEqual([
        '-main',
        '+both',
      ]);
      const root = commits.find((commit) => commit.subject === 'initial')?.hash ?? '';
      expect(changedLines((await reader.diff({ path: 'base.txt', commit: root })).diff)).toEqual([
        '+base',
      ]);
    },
    GIT_DIFF_TIMEOUT_MS
  );
});

describe('Git diff route: renamed files', () => {
  const lines = `${Array.from({ length: 40 }, (_, index) => `line ${index + 1}`).join('\n')}\n`;

  it.skipIf(!hasGit)(
    'shows only what changed, staged and in a commit',
    async () => {
      const other = lines.replaceAll('line', 'row');
      const workdir = await createRepo({ 'old name.txt': lines, 'source.txt': other });
      await runFixtureGit(workdir, ['config', 'diff.renames', 'false']);
      await runFixtureGit(workdir, ['mv', 'old name.txt', 'new name.txt']);
      const reader = await gitReader(workdir);
      const paths = { path: 'new name.txt', oldPath: 'old name.txt' };

      const staged = await reader.diff({ ...paths, staged: 'true' });
      expect(changedLines(staged.diff)).toEqual([]);
      expect(staged.diff).toContain('similarity index 100%\nrename from old name.txt\n');

      await writeFile(join(workdir, 'new name.txt'), `${lines}added\n`);
      await writeFile(join(workdir, 'source.txt'), `${other}source edit\n`);
      await writeFile(join(workdir, 'copy.txt'), other);
      await commitAll(workdir, 'rename, copy and edit');
      const { commits } = await reader.history();
      const hash = commits[0]?.hash ?? '';

      expect(changedLines((await reader.diff({ ...paths, commit: hash })).diff)).toEqual([
        '+added',
      ]);
      const { files } = await reader.commit(hash);
      const copied = files.find((file) => file.path === 'copy.txt');
      expect(copied).toMatchObject({ status: 'copied', oldPath: 'source.txt' });
      // The source's own edit belongs to its row, not to the copy's diff.
      const copy = await reader.diff({ path: 'copy.txt', oldPath: 'source.txt', commit: hash });
      expect(changedLines(copy.diff)).toEqual([]);
      expect(copy.diff).toContain('copy from source.txt\n');
    },
    GIT_DIFF_TIMEOUT_MS
  );

  it.skipIf(!hasGit)(
    'refuses an old path outside the repository',
    async () => {
      const workdir = await createRepo({ 'kept.txt': 'kept\n' });
      const user = await insertTestUser();
      const chat = await insertTestChat(user.id, { workdir });
      const authenticated = createAuthenticatedApiTestApp(user, gitRoutes);
      restoreAuth = authenticated.restore;

      for (const oldPath of ['../outside.txt', '/etc/hostname']) {
        const url = new URL('http://localhost/git/diff');
        url.searchParams.set('chatId', chat.id);
        url.searchParams.set('path', 'kept.txt');
        url.searchParams.set('oldPath', oldPath);
        const response = await authenticated.app.handle(new Request(url.toString()));
        expect(response.status, `(oldPath ${oldPath}): expected 422`).toBe(422);
      }
    },
    GIT_DIFF_TIMEOUT_MS
  );
});
