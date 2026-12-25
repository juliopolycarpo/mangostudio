/**
 * Undoes random turns against the real Local runtime. The names nest, so files
 * and directories take each other's place, and some undos are stopped halfway
 * and run again. Nobody else changes a file, so every undo has to succeed.
 *
 * In the second test somebody else puts a file on the disk after the turn. An undo
 * it blocks has to name it and change nothing.
 *
 * The seed is fixed. A failure lists what its turn did.
 */

import { beforeAll, expect, it } from 'bun:test';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { fixtures } from '@mangostudio/shared/test-utils';

import { getDb } from '../../../../src/db/database';
import {
  FileCheckpointConflictError,
  revertMessageFileCheckpoints,
} from '../../../../src/modules/file-checkpoints/application/revert-message-checkpoints';
import { executeCreateFile } from '../../../../src/services/tools/builtin/create-file';
import { executeDeleteFile } from '../../../../src/services/tools/builtin/delete-file';
import { executeMoveFile } from '../../../../src/services/tools/builtin/move-file';
import { executeReadFile } from '../../../../src/services/tools/builtin/read-file';
import { executeWriteFile } from '../../../../src/services/tools/builtin/write-file';
import type { ToolContext } from '../../../../src/services/tools/types';
import { insertTestChat, insertTestMessage, type UserFixture } from '../../../support/factories';
import { insertUserWithLocalRuntime } from '../../../support/fixtures/local-runtime-user';
import { removeFixtureDirSync } from '../../../support/remove-fixture-dir';

const TURNS = 80;
const SEED = 3;
const NAMES = ['a', 'b', 'c', 'a/x', 'a/y', 'b/x', 'a/x/z', 'b/x/z'];

/** mulberry32: the same numbers for the same seed on every platform. */
function randomNumbers(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
  };
}

interface Tree {
  /** Content by name, in name order. */
  files: Record<string, string>;
  /** Parents before their children. */
  directories: string[];
}

function readTree(root: string): Tree {
  const tree: Tree = { files: {}, directories: [] };
  const entries = readdirSync(root, { recursive: true, withFileTypes: true });
  const named = entries.map((entry) => ({
    name: join(entry.parentPath, entry.name)
      .slice(root.length + 1)
      .replaceAll('\\', '/'),
    isDirectory: entry.isDirectory(),
  }));
  for (const { name, isDirectory } of named.sort((l, r) => (l.name < r.name ? -1 : 1))) {
    if (isDirectory) tree.directories.push(name);
    else tree.files[name] = readFileSync(join(root, name), 'utf8');
  }
  return tree;
}

function freeNames({ files, directories }: Tree): string[] {
  return NAMES.filter(
    (name) =>
      !(name in files) &&
      !directories.includes(name) &&
      !Object.keys(files).some((file) => name.startsWith(`${file}/`))
  );
}

let user: UserFixture;

beforeAll(async () => {
  user = await insertUserWithLocalRuntime();
});

function pickWith(random: () => number) {
  return <T>(items: readonly T[]): T => {
    const item = items[Math.floor(random() * items.length)];
    if (item === undefined)
      throw new Error('expected at least one item to pick from | received: 0');
    return item;
  };
}

/** What `rmdir` in a shell command does: only empty directories go. */
function removeEmptyDirectories(root: string): string[] {
  const directories = readTree(root).directories.reverse();
  return directories.filter((directory) => {
    if (readdirSync(join(root, directory)).length > 0) return false;
    rmdirSync(join(root, directory));
    return true;
  });
}

interface RandomTurn {
  /** The files before the turn. */
  before: Record<string, string>;
  /** What the turn did, for the failure message. */
  done: string[];
  revert: () => Promise<unknown>;
}

async function playRandomTurn(random: () => number, root: string): Promise<RandomTurn> {
  const pick = pickWith(random);
  const chat = await insertTestChat(user.id);
  const messageId = fixtures.uuid();
  await insertTestMessage(chat.id, { id: messageId, role: 'ai' });
  const context: ToolContext = {
    userId: user.id,
    chatId: chat.id,
    assistantMessageId: messageId,
    db: getDb(),
    workdir: root,
    parameters: {},
  };
  const revert = () => revertMessageFileCheckpoints(getDb(), chat.id, messageId);

  for (const name of NAMES) {
    if (random() < 0.4 && freeNames(readTree(root)).includes(name)) {
      await Bun.write(join(root, name), `original ${name}`);
    }
  }
  const before = readTree(root).files;

  const done: string[] = [];
  const steps = 2 + Math.floor(random() * 8);
  for (let step = 0; step < steps; step++) {
    const tree = readTree(root);
    const present = Object.keys(tree.files);
    const free = freeNames(tree);
    const content = `written in step ${step}`;
    const kind = random();
    if (kind < 0.12) {
      done.push(...removeEmptyDirectories(root).map((directory) => `rmdir ${directory}`));
    } else if (kind < 0.35 && free.length > 0) {
      const name = pick(free);
      done.push(`create ${name}`);
      await executeCreateFile({ path: join(root, name), content }, context);
    } else if (kind < 0.72 && present.length > 0) {
      const name = pick(present);
      const path = join(root, name);
      await executeReadFile({ path, maxLines: 10 }, context);
      done.push(`${kind < 0.5 ? 'write' : 'delete'} ${name}`);
      if (kind < 0.5) await executeWriteFile({ path, content }, context);
      else await executeDeleteFile({ path }, context);
    } else if (present.length > 0 && free.length > 0) {
      const [from, to] = [pick(present), pick(free)];
      done.push(`move ${from} ${to}`);
      await executeMoveFile({ from: join(root, from), to: join(root, to) }, context);
    }
  }
  return { before, done, revert };
}

async function undoOneRandomTurn(random: () => number, root: string): Promise<void> {
  const pick = pickWith(random);
  const { before, done, revert } = await playRandomTurn(random, root);

  // A directory nothing can be written to stops an undo wherever it gets there.
  // Windows and root ignore the mode, so the undo just finishes there.
  const locked = join(root, pick(['', ...readTree(root).directories]));
  chmodSync(locked, 0o555);
  const stopped = await revert().then(
    () => 'finished',
    (error: Error) => `stopped: ${error.message}`
  );
  // The undo may have removed the directory.
  if (existsSync(locked)) chmodSync(locked, 0o755);
  done.push(`undo with ${locked} read-only ${stopped}`);

  await revert().catch((error: Error) => {
    throw new Error(`the undo has to succeed | received: ${error.message}\n${done.join('\n')}`);
  });
  expect({ done, files: readTree(root).files }).toEqual({ done, files: before });
}

/** Returns whether the other file blocked the undo from making a directory. */
async function undoWithAnotherFile(random: () => number, root: string): Promise<boolean> {
  const { before, done, revert } = await playRandomTurn(random, root);
  removeEmptyDirectories(root);
  const free = freeNames(readTree(root));
  if (free.length === 0) return false;
  const name = pickWith(random)(free);
  const path = join(root, name);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, 'not part of the turn');
  done.push(`somebody else creates ${name}`);

  const blocked = readTree(root);
  const refusal = await revert().then(
    () => null,
    (error: Error) => error
  );
  if (refusal === null) {
    const files = { ...before, [name]: 'not part of the turn' };
    expect({ done, files: readTree(root).files }).toEqual({ done, files });
    return false;
  }

  expect({ done, ...readTree(root) }, `a refused undo changes nothing: ${refusal}`).toEqual({
    done,
    ...blocked,
  });
  if (!(refusal instanceof FileCheckpointConflictError)) {
    throw new Error(`expected a conflict | received: ${refusal}\n${done.join('\n')}`);
  }
  // A directory made for the file can be what is in the way.
  const above = `${refusal.resolvedPath}/`.replaceAll('\\', '/');
  if (!`${path}/`.replaceAll('\\', '/').startsWith(above)) {
    throw new Error(
      `expected a conflict that names ${path} | received: ${refusal.message}\n${done.join('\n')}`
    );
  }
  expect({ done, reason: refusal.reason }).toEqual({ done, reason: 'in-the-way' });

  unlinkSync(path);
  removeEmptyDirectories(root);
  await revert().catch((error: Error) => {
    throw new Error(
      `the undo has to succeed without that file | received: ${error.message}\n${done.join('\n')}`
    );
  });
  expect({ done, files: readTree(root).files }).toEqual({ done, files: before });
  return Object.keys(before).some((file) => file.startsWith(`${name}/`));
}

async function inEachScratchRoot(play: (root: string) => Promise<void>): Promise<void> {
  for (let turn = 0; turn < TURNS; turn++) {
    const root = mkdtempSync(join(tmpdir(), 'random-turn-undo-'));
    try {
      await play(root);
    } finally {
      removeFixtureDirSync({ role: 'random-turn-undo', path: root });
    }
  }
}

it('undoes random turns, also after a stop halfway', async () => {
  const random = randomNumbers(SEED);
  await inEachScratchRoot((root) => undoOneRandomTurn(random, root));
}, 60_000);

it('changes nothing when somebody else’s file blocks the undo of a random turn', async () => {
  const random = randomNumbers(SEED);
  let whereADirectoryGoes = 0;
  await inEachScratchRoot(async (root) => {
    if (await undoWithAnotherFile(random, root)) whereADirectoryGoes += 1;
  });
  // The seed has to reach the case where the undo needs a directory there.
  expect(whereADirectoryGoes).toBeGreaterThan(0);
}, 60_000);
