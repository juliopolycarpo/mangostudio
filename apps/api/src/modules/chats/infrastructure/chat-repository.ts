import { isAgentId } from '@mangostudio/shared/agents';
import type {
  ChatRunnerConfiguration,
  ChatRunnerModelSelection,
  ChatRunnerPermissions,
} from '@mangostudio/shared/chat';
import { LOCAL_ENVIRONMENT_ID } from '@mangostudio/shared/environments';
import {
  isExternalAgentTargetId,
  normalizeApprovalRouting,
  normalizePermissionLevel,
  usableVendorId,
  vendorSelection,
} from '@mangostudio/shared/external-agents';
import { type Kysely, type RawBuilder, type Selectable, sql, type Updateable } from 'kysely';

import type { Database } from '../../../db/types';
import { generateId } from '../../../utils/id';
import type { ChatListCursor } from '../domain/chat-list-cursor';
import { chatSearchKey, foldForSearch } from '../domain/chat-search-key';

class ChatRunnerCorruptionError extends Error {
  constructor(chatId: string, reason: string) {
    super(`Chat ${chatId} has a corrupt runner configuration: ${reason}`);
    this.name = 'ChatRunnerCorruptionError';
  }
}

export class RunnerKindImmutableError extends Error {
  constructor(chatId: string) {
    super(`Chat ${chatId} already has turns; runner kind cannot change.`);
    this.name = 'RunnerKindImmutableError';
  }
}

/** SQLite stores the tri-state override as NULL (inherit) or 0/1. */
function toOverrideFlag(value: number | null): boolean | null {
  return value === null ? null : value !== 0;
}

/** Exactly what {@link toRunnerConfiguration} reads, so narrow selects qualify. */
type RunnerColumns = Pick<
  Selectable<Database['chats']>,
  'id' | 'runnerKind' | 'runnerAgentId' | 'runnerTargetId'
>;

/** Exactly what {@link toRunnerPermissions} reads. */
type RunnerPermissionColumns = Pick<
  Selectable<Database['chats']>,
  'runnerPermissionLevel' | 'runnerApprovalRouting'
>;

/**
 * Maps the two permission columns to the contract shape.
 *
 * NULL stays absent rather than becoming a default: the turn path normalizes an
 * unmade choice restrictively, and the selector has to be able to tell "nothing
 * chosen" from "read-only chosen" to show the vendor's own default instead of a
 * radio the user never pressed. A value that is no longer in the union is
 * dropped for the same reason — it is not a choice this build can honor.
 */
function toRunnerPermissions(row: RunnerPermissionColumns): ChatRunnerPermissions {
  const level = normalizePermissionLevel(row.runnerPermissionLevel);
  const routing = normalizeApprovalRouting(row.runnerApprovalRouting);
  return {
    ...(level.recognized ? { level: level.value } : {}),
    ...(routing.recognized ? { routing: routing.value } : {}),
  };
}

/** Exactly what {@link toRunnerModelSelection} reads. */
type RunnerModelColumns = Pick<Selectable<Database['chats']>, 'runnerModel' | 'runnerEffort'>;

/**
 * Maps the two model columns to the contract shape.
 *
 * NULL stays absent for the same reason it does above — the selector has to
 * distinguish "nothing chosen" from a choice — but there is no union to check a
 * present value against, and deliberately so: the catalog lives on the runtime,
 * so the API cannot know whether `opus` is still a model this vendor offers.
 * Reading it back unchanged is correct; `pickModel` is where a value the
 * catalog no longer lists is dropped, and the adapter is where one that is
 * unsafe on a command line is.
 *
 * Empty strings are treated as absent. A column holding one is not a choice
 * anybody made, and passing it on would put `--model ''` within reach.
 */
function toRunnerModelSelection(row: RunnerModelColumns): ChatRunnerModelSelection {
  return vendorSelection(row.runnerModel, row.runnerEffort);
}

/**
 * Maps the flat `runnerKind`/`runnerAgentId`/`runnerTargetId` columns to the
 * typed union at this boundary; nothing above the repository sees the flat
 * form. A row whose kind/companion-column pairing is impossible is corrupt
 * and throws loudly. A well-shaped but no-longer-resolvable agent id
 * (existence is checked when the turn resolves the profile, not here) is a
 * known shape with a missing referent, so it normalizes to `default` instead.
 */
function toRunnerConfiguration(row: RunnerColumns): ChatRunnerConfiguration {
  if (row.runnerKind === 'mangostudio') {
    if (!row.runnerAgentId) {
      throw new ChatRunnerCorruptionError(
        row.id,
        "runnerKind='mangostudio' requires a non-null runnerAgentId"
      );
    }
    if (!isAgentId(row.runnerAgentId)) {
      console.warn(
        `[chat-repository] chat ${row.id} has unresolvable runnerAgentId '${row.runnerAgentId}'; normalizing to 'default'`
      );
      return { kind: 'mangostudio', agentId: 'default' };
    }
    return { kind: 'mangostudio', agentId: row.runnerAgentId };
  }

  if (row.runnerKind === 'external') {
    // Narrowed through the contract's own guard, never a list restated here:
    // the update route accepts any target `ExternalAgentTargetIdSchema` admits,
    // so a copy that fell behind it would make a chat this hub happily wrote
    // unreadable on every later read.
    if (!row.runnerTargetId || !isExternalAgentTargetId(row.runnerTargetId)) {
      throw new ChatRunnerCorruptionError(
        row.id,
        "runnerKind='external' requires a valid runnerTargetId"
      );
    }
    return { kind: 'external', targetId: row.runnerTargetId };
  }

  throw new ChatRunnerCorruptionError(row.id, `unknown runnerKind '${row.runnerKind}'`);
}

/**
 * Every chat column except the two persisted-state blobs. A read that does not
 * parse them selects this list so SQLite never loads them: a provider
 * continuation envelope can be kilobytes per chat.
 */
const CHAT_COLUMNS = [
  'id',
  'title',
  'createdAt',
  'updatedAt',
  'model',
  'textModel',
  'imageModel',
  'runnerKind',
  'runnerAgentId',
  'runnerTargetId',
  'runnerPermissionLevel',
  'runnerApprovalRouting',
  'runnerModel',
  'runnerEffort',
  'workdir',
  'environmentId',
  'restrictToolsToWorkdir',
  'userId',
] as const;

const CHAT_STATE_COLUMNS = ['lastProviderState', 'lastContextState'] as const;

type ChatColumnsRow = Pick<Selectable<Database['chats']>, (typeof CHAT_COLUMNS)[number]>;
type ChatStateRow = Pick<Selectable<Database['chats']>, (typeof CHAT_STATE_COLUMNS)[number]>;

function mapChatRow(row: ChatColumnsRow): ChatRecord {
  return {
    id: row.id,
    title: row.title,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    model: row.model,
    textModel: row.textModel,
    imageModel: row.imageModel,
    runner: toRunnerConfiguration(row),
    runnerPermissions: toRunnerPermissions(row),
    runnerModelSelection: toRunnerModelSelection(row),
    workdir: row.workdir,
    environmentId: row.environmentId,
    restrictToolsToWorkdir: toOverrideFlag(row.restrictToolsToWorkdir),
    userId: row.userId,
  };
}

function mapChatRowWithState(row: ChatColumnsRow & ChatStateRow): ChatRecordWithState {
  return {
    ...mapChatRow(row),
    lastProviderState: row.lastProviderState,
    lastContextState: row.lastContextState,
  };
}

export interface CreateChatData {
  title: string;
  model?: string | null;
  userId: string;
  environmentId?: string;
  /** Defaults to MangoStudio's own default agent. */
  runner?: ChatRunnerConfiguration;
  workdir?: string | null;
}

export interface UpdateChatData {
  title?: string;
  model?: string;
  textModel?: string;
  imageModel?: string;
  runner?: ChatRunnerConfiguration;
  runnerPermissions?: ChatRunnerPermissions;
  runnerModelSelection?: ChatRunnerModelSelection;
  workdir?: string | null;
  environmentId?: string;
  restrictToolsToWorkdir?: boolean | null;
}

export interface ChatRecord {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  model: string | null;
  textModel: string | null;
  imageModel: string | null;
  runner: ChatRunnerConfiguration;
  runnerPermissions: ChatRunnerPermissions;
  runnerModelSelection: ChatRunnerModelSelection;
  workdir: string | null;
  environmentId: string;
  restrictToolsToWorkdir: boolean | null;
  userId: string | null;
}

/** A chat with the persisted provider and context state the context meter reads. */
export interface ChatRecordWithState extends ChatRecord {
  lastProviderState: string | null;
  lastContextState: string | null;
}

/**
 * Whether the already folded `needle` occurs in what the sidebar's search box
 * reads from a chat: its title, its workdir's last path segment and its runner
 * label, the same three fields as `chatSearchText` on the client. They sit in
 * `chats.searchText`, folded when the chat is written (see `chatSearchKey`), so
 * the needle must come from the same `foldForSearch`.
 *
 * `instr` rather than `LIKE`: the needle is taken literally, so `%` and `_`
 * need no escaping.
 */
function chatSearchMatch(foldedNeedle: string): RawBuilder<boolean> {
  return sql<boolean>`instr(searchText, ${foldedNeedle}) > 0`;
}

/** A listed chat with the `rowid` that places it inside a tie of `updatedAt`. */
export interface ListedChat extends ChatRecordWithState {
  rowid: number;
}

/** One page of one user's chats, in list order. */
export interface ChatListSlice {
  chats: ListedChat[];
  /** Whether a chat follows the last one returned. */
  hasMore: boolean;
}

/**
 * One page of the chats one user owns, most recently updated first, with the
 * state the list needs to show each chat's context usage. Chats that share a
 * millisecond keep creation order (`rowid` ascending), as messages do with
 * `timestamp, rowid`. `after` is the last chat of the previous page: the page
 * starts at the first chat behind it in that order, so a chat created, bumped
 * or deleted between two requests moves no row of a later page.
 *
 * The `(userId, updatedAt DESC)` index supplies both keys, so SQLite streams
 * rows instead of sorting them; `rowid DESC` or `id` would bring the sort back.
 * The `updatedAt <=` bound is what the index can seek on; the `OR` beneath it
 * then drops only the chats of the tied millisecond that precede the cursor.
 * One extra row is read to learn whether another page exists.
 *
 * `search` keeps only the chats it matches, ignoring case and accents (see
 * {@link chatSearchMatch}); it is folded here, the one place that reads the
 * column. The match cannot use an index, so SQLite still walks the user's chats
 * in index order and tests each one, stopping at the first `limit + 1` that
 * match. A search that folds to nothing (marks alone) filters nothing.
 */
export async function listPageByUserId(
  userId: string,
  page: { limit: number; after?: ChatListCursor; search?: string },
  db: Kysely<Database>
): Promise<ChatListSlice> {
  let query = db
    .selectFrom('chats')
    .select([...CHAT_COLUMNS, ...CHAT_STATE_COLUMNS, sql<number>`rowid`.as('rowid')])
    .where('userId', '=', userId);
  const foldedSearch = page.search ? foldForSearch(page.search) : '';
  if (foldedSearch) query = query.where(chatSearchMatch(foldedSearch));
  const { after } = page;
  if (after) {
    query = query
      .where('updatedAt', '<=', after.updatedAt)
      .where((eb) =>
        eb.or([eb('updatedAt', '<', after.updatedAt), eb(sql`rowid`, '>', after.rowid)])
      );
  }
  const rows = await query
    .orderBy('updatedAt', 'desc')
    .orderBy(sql`rowid`, 'asc')
    .limit(page.limit + 1)
    .execute();
  return {
    chats: rows
      .slice(0, page.limit)
      .map((row) => ({ ...mapChatRowWithState(row), rowid: row.rowid })),
    hasMore: rows.length > page.limit,
  };
}

/** One user's chats that share a folder and a harness. */
export interface ChatUsageGroup {
  environmentId: string;
  workdir: string | null;
  /** The runner of the most recent chat of the group. */
  runner: ChatRunnerConfiguration;
  latestChat: { id: string; title: string };
  sessionCount: number;
  /** How many of them were active at or after `recentSince`. */
  recentSessionCount: number;
}

/**
 * All of one user's chats, grouped by machine, folder and harness, the group
 * with the latest activity first.
 *
 * `max(updatedAt)` has to stay the only `min`/`max` of the query: SQLite then
 * takes the columns outside the grouping from the row that holds the maximum.
 */
export async function listUsageGroupsByUserId(
  userId: string,
  recentSince: number,
  db: Kysely<Database>
): Promise<ChatUsageGroup[]> {
  const rows = await db
    .selectFrom('chats')
    .select((eb) => [
      'id',
      'title',
      'environmentId',
      'workdir',
      'runnerKind',
      'runnerAgentId',
      'runnerTargetId',
      eb.fn.max('updatedAt').as('latestAt'),
      eb.fn.countAll<number>().as('sessionCount'),
      sql<number>`sum(updatedAt >= ${recentSince})`.as('recentSessionCount'),
    ])
    .where('userId', '=', userId)
    .groupBy(['environmentId', 'workdir', 'runnerKind', 'runnerTargetId'])
    .orderBy('latestAt', 'desc')
    .orderBy(sql`rowid`, 'asc')
    .execute();
  return rows.map((row) => ({
    environmentId: row.environmentId,
    workdir: row.workdir,
    runner: toRunnerConfiguration(row),
    latestChat: { id: row.id, title: row.title },
    sessionCount: row.sessionCount,
    recentSessionCount: row.recentSessionCount,
  }));
}

/** Exactly what the batched git state read consumes; narrow on purpose so a
 * corrupt runner column in one row cannot throw the whole batch away. It has to
 * keep satisfying that read's own `GitSummaryChat` port, which a unit test in
 * the git module holds it to. */
export type ChatWorkdirRow = Pick<
  Selectable<Database['chats']>,
  'id' | 'workdir' | 'environmentId'
>;

/**
 * Batch lookup filtered to one owner: ids that do not exist or belong to
 * another user are simply absent, so callers cannot tell the two apart.
 */
export async function listByIdsForUser(
  ids: readonly string[],
  userId: string,
  db: Kysely<Database>
): Promise<ChatWorkdirRow[]> {
  if (ids.length === 0) return [];
  return await db
    .selectFrom('chats')
    .select(['id', 'workdir', 'environmentId'])
    .where('id', 'in', [...ids])
    .where('userId', '=', userId)
    .execute();
}

/** One chat bound to a folder: its id and the workdir exactly as stored. */
export interface ChatWorkdirBinding {
  readonly chatId: string;
  readonly workdir: string;
}

/**
 * Every other chat one user has bound to a folder on one machine, with the
 * stored workdir, excluding `excludeChatId`.
 *
 * Returned verbatim and left to the caller to compare: whether two paths name
 * one directory (a symlink and its target, `C:\Repo` and `c:\repo` on a
 * case-folding volume) is the target machine's rule, not the database's. The
 * realtime fan-out for GitHub writes matches siblings from this list, once the
 * runtime has resolved both sides.
 *
 * @example
 * const bindings = await listOtherChatBindings(userId, environmentId, chatId, db);
 */
export async function listOtherChatBindings(
  userId: string,
  environmentId: string,
  excludeChatId: string,
  db: Kysely<Database>
): Promise<ChatWorkdirBinding[]> {
  const rows = await db
    .selectFrom('chats')
    .select(['id', 'workdir'])
    .where('userId', '=', userId)
    .where('environmentId', '=', environmentId)
    .where('id', '!=', excludeChatId)
    .where('workdir', 'is not', null)
    .execute();
  return rows.flatMap((row) =>
    row.workdir === null ? [] : [{ chatId: row.id, workdir: row.workdir }]
  );
}

/**
 * The stored workdirs of {@link listOtherChatBindings}, for a caller that does
 * not need to know which chat holds each one.
 *
 * @example
 * const workdirs = await listOtherChatWorkdirs(userId, environmentId, chatId, db);
 */
export async function listOtherChatWorkdirs(
  userId: string,
  environmentId: string,
  excludeChatId: string,
  db: Kysely<Database>
): Promise<string[]> {
  const bindings = await listOtherChatBindings(userId, environmentId, excludeChatId, db);
  return bindings.map((binding) => binding.workdir);
}

export async function getById(id: string, db: Kysely<Database>): Promise<ChatRecord | undefined> {
  const row = await db
    .selectFrom('chats')
    .select(CHAT_COLUMNS)
    .where('id', '=', id)
    .executeTakeFirst();
  return row ? mapChatRow(row) : undefined;
}

/** {@link getById} plus the persisted state, for the one reader that parses it. */
export async function getByIdWithState(
  id: string,
  db: Kysely<Database>
): Promise<ChatRecordWithState | undefined> {
  const row = await db
    .selectFrom('chats')
    .select([...CHAT_COLUMNS, ...CHAT_STATE_COLUMNS])
    .where('id', '=', id)
    .executeTakeFirst();
  return row ? mapChatRowWithState(row) : undefined;
}

function runnerColumns(
  runner: ChatRunnerConfiguration
): Pick<Updateable<Database['chats']>, 'runnerKind' | 'runnerAgentId' | 'runnerTargetId'> {
  return {
    runnerKind: runner.kind,
    runnerAgentId: runner.kind === 'mangostudio' ? runner.agentId : null,
    runnerTargetId: runner.kind === 'external' ? runner.targetId : null,
  };
}

export async function createChat(data: CreateChatData, db: Kysely<Database>): Promise<ChatRecord> {
  const now = Date.now();
  const chat: ChatRecord = {
    id: generateId(),
    title: data.title,
    createdAt: now,
    updatedAt: now,
    model: data.model ?? null,
    textModel: null,
    imageModel: null,
    runner: data.runner ?? { kind: 'mangostudio', agentId: 'default' },
    runnerPermissions: {},
    runnerModelSelection: {},
    workdir: data.workdir ?? null,
    environmentId: data.environmentId ?? LOCAL_ENVIRONMENT_ID,
    restrictToolsToWorkdir: null,
    userId: data.userId,
  };
  await db
    .insertInto('chats')
    .values({
      id: chat.id,
      title: chat.title,
      createdAt: chat.createdAt,
      updatedAt: chat.updatedAt,
      model: chat.model,
      textModel: chat.textModel,
      imageModel: chat.imageModel,
      ...runnerColumns(chat.runner),
      runnerPermissionLevel: null,
      runnerModel: null,
      runnerEffort: null,
      runnerApprovalRouting: null,
      workdir: chat.workdir,
      searchText: chatSearchKey({
        title: chat.title,
        workdir: chat.workdir,
        runnerKind: chat.runner.kind,
        runnerTargetId: chat.runner.kind === 'external' ? chat.runner.targetId : null,
      }),
      environmentId: chat.environmentId,
      restrictToolsToWorkdir: null,
      userId: chat.userId,
      lastProviderState: null,
      lastContextState: null,
    })
    .execute();
  return chat;
}

/**
 * D14: a chat's transcript must never mix owners. Once a chat has at least
 * one persisted message, its runner `kind` is immutable — changing the agent
 * within `mangostudio` or the target within `external` stays allowed.
 */
async function assertRunnerKindChangeAllowed(
  chatId: string,
  userId: string,
  nextKind: ChatRunnerConfiguration['kind'],
  db: Kysely<Database>
): Promise<void> {
  const current = await db
    .selectFrom('chats')
    .select('runnerKind')
    .where('id', '=', chatId)
    .where('userId', '=', userId)
    .executeTakeFirst();
  if (!current || current.runnerKind === nextKind) return;

  const existingMessage = await db
    .selectFrom('messages')
    .select('id')
    .where('chatId', '=', chatId)
    .limit(1)
    .executeTakeFirst();
  if (existingMessage) {
    throw new RunnerKindImmutableError(chatId);
  }
}

export async function updateChat(
  id: string,
  userId: string,
  data: UpdateChatData,
  db: Kysely<Database>
): Promise<void> {
  const dbUpdates: Updateable<Database['chats']> = {};
  if (data.title !== undefined) dbUpdates.title = data.title;
  if (data.model !== undefined) dbUpdates.model = data.model;
  if (data.textModel !== undefined) dbUpdates.textModel = data.textModel;
  if (data.imageModel !== undefined) dbUpdates.imageModel = data.imageModel;
  if (data.runner !== undefined) Object.assign(dbUpdates, runnerColumns(data.runner));
  if (data.runnerPermissions !== undefined) {
    // Written as a pair: the two axes compose into one configuration the adapter
    // vetted, and patching one while leaving the other stale is how an
    // unsupported combination reaches a vendor.
    dbUpdates.runnerPermissionLevel = data.runnerPermissions.level ?? null;
    dbUpdates.runnerApprovalRouting = data.runnerPermissions.routing ?? null;
  }
  if (data.runnerModelSelection !== undefined) {
    // Also a pair, for a different reason: an effort belongs to the model it
    // was chosen for, so keeping a stale one alongside a new model would send
    // the vendor a combination nobody picked.
    // Trimmed on the way in as well as on the way out, so the row never holds
    // a value the read path would reject as blank.
    dbUpdates.runnerModel = usableVendorId(data.runnerModelSelection.model) ?? null;
    dbUpdates.runnerEffort = usableVendorId(data.runnerModelSelection.effort) ?? null;
  }
  if (data.workdir !== undefined) dbUpdates.workdir = data.workdir;
  if (data.environmentId !== undefined) dbUpdates.environmentId = data.environmentId;
  if (data.restrictToolsToWorkdir !== undefined) {
    dbUpdates.restrictToolsToWorkdir =
      data.restrictToolsToWorkdir === null ? null : data.restrictToolsToWorkdir ? 1 : 0;
  }

  if (Object.keys(dbUpdates).length === 0) return;

  const runner = data.runner;
  // The search text folds the title, the workdir folder and the runner label
  // together, so a change to any one of them needs the other two as they are
  // stored: they are read and the row written under one transaction below.
  const changesSearchText =
    data.title !== undefined || data.workdir !== undefined || runner !== undefined;
  if (runner === undefined && !changesSearchText) {
    await db
      .updateTable('chats')
      .set(dbUpdates)
      .where('id', '=', id)
      .where('userId', '=', userId)
      .execute();
    return;
  }

  const guardedWrite = async (trx: Kysely<Database>): Promise<void> => {
    if (runner !== undefined) await assertRunnerKindChangeAllowed(id, userId, runner.kind, trx);
    if (changesSearchText) {
      const current = await trx
        .selectFrom('chats')
        .select(['title', 'workdir', 'runnerKind', 'runnerTargetId'])
        .where('id', '=', id)
        .where('userId', '=', userId)
        .executeTakeFirst();
      // Not this user's chat: the write below would touch no row either.
      if (!current) return;
      dbUpdates.searchText = chatSearchKey({
        title: data.title ?? current.title,
        workdir: data.workdir !== undefined ? data.workdir : current.workdir,
        runnerKind: dbUpdates.runnerKind ?? current.runnerKind,
        runnerTargetId:
          runner !== undefined ? (dbUpdates.runnerTargetId ?? null) : current.runnerTargetId,
      });
    }
    await trx
      .updateTable('chats')
      .set(dbUpdates)
      .where('id', '=', id)
      .where('userId', '=', userId)
      .execute();
  };

  // The D14 guard reads `messages` and then writes `chats`, so it only holds
  // if both happen under one transaction — otherwise the chat's first turn can
  // commit between the two statements and the kind changes anyway. SQLite
  // serializes writers, so the transaction alone closes the window.
  //
  // A caller that already opened one hands it in, and Kysely refuses to nest:
  // running the same two statements on it keeps the guarantee without the
  // second `BEGIN` that would throw.
  if (db.isTransaction) {
    await guardedWrite(db);
    return;
  }
  await db.transaction().execute(guardedWrite);
}

export async function deleteChat(id: string, userId: string, db: Kysely<Database>): Promise<void> {
  await db.deleteFrom('chats').where('id', '=', id).where('userId', '=', userId).execute();
}

export async function verifyChatOwnership(
  chatId: string,
  userId: string,
  db: Kysely<Database>
): Promise<boolean> {
  const chat = await db
    .selectFrom('chats')
    .select('userId')
    .where('id', '=', chatId)
    .executeTakeFirst();
  return chat?.userId === userId;
}

/** Chat fields a generation turn needs; excludes the large persisted state blobs. */
export interface OwnedChatRecord {
  runner: ChatRunnerConfiguration;
  runnerPermissions: ChatRunnerPermissions;
  runnerModelSelection: ChatRunnerModelSelection;
  workdir: string | null;
  environmentId: string;
  restrictToolsToWorkdir: boolean | null;
}

export async function getOwnedChat(
  chatId: string,
  userId: string,
  db: Kysely<Database>
): Promise<OwnedChatRecord | undefined> {
  const row = await db
    .selectFrom('chats')
    .select([
      'id',
      'runnerKind',
      'runnerAgentId',
      'runnerTargetId',
      'runnerPermissionLevel',
      'runnerApprovalRouting',
      'runnerModel',
      'runnerEffort',
      'workdir',
      'environmentId',
      'restrictToolsToWorkdir',
    ])
    .where('id', '=', chatId)
    .where('userId', '=', userId)
    .executeTakeFirst();
  if (!row) return undefined;
  return {
    runner: toRunnerConfiguration(row),
    runnerPermissions: toRunnerPermissions(row),
    runnerModelSelection: toRunnerModelSelection(row),
    workdir: row.workdir,
    environmentId: row.environmentId,
    restrictToolsToWorkdir: toOverrideFlag(row.restrictToolsToWorkdir),
  };
}
