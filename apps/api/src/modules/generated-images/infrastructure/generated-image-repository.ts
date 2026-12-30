import type { GeneratedImageArtifact } from '@mangostudio/shared/chat';
import type { GalleryItem } from '@mangostudio/shared/types';
import { type ExpressionBuilder, type Kysely, sql } from 'kysely';

import type { Database, GeneratedImageSelect } from '../../../db/types';
import { safeJsonParse } from '../../../lib/safe-parse';
import {
  type GalleryCursor,
  type GalleryEntry,
  tiedRowidCeiling,
} from '../../messages/domain/gallery-cursor';

export interface CreateGeneratedImageArtifactData {
  id: string;
  userId: string;
  chatId: string;
  messageId: string;
  prompt: string;
  imageUrl: string;
  createdAt: number;
  toolCallId?: string | null;
  modelName?: string | null;
  generationTime?: string | null;
  metadata?: Record<string, unknown> | null;
}

export interface ListGeneratedImagesOptions {
  /** Position of the last image of the previous page; only later ones are returned. */
  cursor?: GalleryCursor;
  limit?: number;
}

function serializeMetadata(metadata: Record<string, unknown> | null | undefined): string | null {
  return metadata ? JSON.stringify(metadata) : null;
}

function mapGeneratedImage(row: GeneratedImageSelect): GeneratedImageArtifact {
  return {
    id: row.id,
    chatId: row.chatId,
    messageId: row.messageId,
    prompt: row.prompt,
    imageUrl: row.imageUrl,
    createdAt: row.createdAt,
    toolCallId: row.toolCallId ?? undefined,
    modelName: row.modelName ?? undefined,
    generationTime: row.generationTime ?? undefined,
    metadata: safeJsonParse(row.metadataJson) ?? undefined,
  };
}

/** Adds an image to the gallery. An id that is already there is the same image and stays as it is. */
export async function insertGeneratedImageArtifact(
  data: CreateGeneratedImageArtifactData,
  db: Kysely<Database>
): Promise<void> {
  await db
    .insertInto('generated_images')
    .values({
      id: data.id,
      userId: data.userId,
      chatId: data.chatId,
      messageId: data.messageId,
      toolCallId: data.toolCallId ?? null,
      prompt: data.prompt,
      imageUrl: data.imageUrl,
      modelName: data.modelName ?? null,
      generationTime: data.generationTime ?? null,
      createdAt: data.createdAt,
      metadataJson: serializeMetadata(data.metadata),
    })
    .onConflict((oc) => oc.column('id').doNothing())
    .execute();
}

/**
 * Whether the gallery records the image at `imageUrl` for other accounts only. An
 * image without a row (one whose turn still runs, or one from before the gallery had
 * a table) has no recorded owner, so it belongs to nobody else.
 */
export async function belongsToAnotherAccount(
  imageUrl: string,
  userId: string,
  db: Kysely<Database>
): Promise<boolean> {
  const owners = await db
    .selectFrom('generated_images')
    .select('userId')
    .distinct()
    .where('imageUrl', '=', imageUrl)
    .execute();
  return owners.length > 0 && !owners.some((owner) => owner.userId === userId);
}

/**
 * A legacy gallery image: an `ai` message carrying `imageUrl` with no
 * `generated_images` row for it. The query must alias `messages` as `ai`.
 *
 * @example
 * db.selectFrom('messages as ai').where(isLegacyGalleryImage);
 */
export function isLegacyGalleryImage(
  eb: ExpressionBuilder<Database & { ai: Database['messages'] }, 'ai'>
) {
  return eb.and([
    eb('ai.role', '=', 'ai'),
    eb('ai.imageUrl', 'is not', null),
    eb.not(
      eb.exists(
        eb
          .selectFrom('generated_images as artifact')
          .select('artifact.id')
          .whereRef('artifact.messageId', '=', 'ai.id')
          .whereRef('artifact.imageUrl', '=', 'ai.imageUrl')
      )
    ),
  ]);
}

/**
 * How many entries of the gallery come from one chat: its rows here, and the image
 * messages from before the table.
 *
 * @example
 * const imageCount = await countChatGalleryImages(chatId, db);
 */
export async function countChatGalleryImages(
  chatId: string,
  db: Kysely<Database>
): Promise<number> {
  const recorded = await db
    .selectFrom('generated_images')
    .select((eb) => eb.fn.countAll<number>().as('count'))
    .where('chatId', '=', chatId)
    .executeTakeFirstOrThrow();
  const legacy = await db
    .selectFrom('messages as ai')
    .select((eb) => eb.fn.countAll<number>().as('count'))
    .where('ai.chatId', '=', chatId)
    .where(isLegacyGalleryImage)
    .executeTakeFirstOrThrow();
  return Number(recorded.count) + Number(legacy.count);
}

export async function listGeneratedImagesByMessageIds(
  messageIds: string[],
  db: Kysely<Database>
): Promise<Map<string, GeneratedImageArtifact[]>> {
  if (messageIds.length === 0) return new Map();

  const rows = await db
    .selectFrom('generated_images')
    .selectAll()
    .where('messageId', 'in', messageIds)
    .orderBy('createdAt', 'asc')
    .orderBy('id', 'asc')
    .execute();

  const artifactsByMessageId = new Map<string, GeneratedImageArtifact[]>();

  for (const row of rows) {
    const artifacts = artifactsByMessageId.get(row.messageId) ?? [];
    artifacts.push(mapGeneratedImage(row));
    artifactsByMessageId.set(row.messageId, artifacts);
  }

  return artifactsByMessageId;
}

/**
 * Lists a user's generated images newest first, ordered by
 * `(createdAt, rowid)` descending. `createdAt` is not unique (images of one
 * batch share it), so the SQLite `rowid` breaks the tie in insertion order.
 * Entries carry the `rowid` and the `artifact` source for the merged gallery
 * cursor; one extra row is fetched so the caller can tell whether more remain.
 *
 * @example
 * const entries = await listGeneratedImagesForGallery(userId, { limit: 50, cursor }, db);
 */
export async function listGeneratedImagesForGallery(
  userId: string,
  opts: ListGeneratedImagesOptions,
  db: Kysely<Database>
): Promise<GalleryEntry<GalleryItem>[]> {
  const limit = opts.limit ?? 50;

  let query = db
    .selectFrom('generated_images')
    .selectAll()
    .select(sql<number>`rowid`.as('rowid'))
    .where('userId', '=', userId)
    .orderBy('createdAt', 'desc')
    .orderBy(sql`rowid`, 'desc');

  if (opts.cursor) {
    const ceiling = tiedRowidCeiling('artifact', opts.cursor);
    query = query.where(sql<boolean>`(createdAt, rowid) < (${opts.cursor.createdAt}, ${ceiling})`);
  }

  const rows = await query.limit(limit + 1).execute();
  return rows.map((row) => ({
    item: mapGeneratedImage(row),
    source: 'artifact',
    rowid: row.rowid,
  }));
}
