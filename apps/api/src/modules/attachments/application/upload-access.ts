import type { Kysely } from 'kysely';

import type { Database } from '../../../db/types';
import { findAttachmentFileOwner } from '../infrastructure/attachment-repository';

/**
 * Whether the user may read the upload at `relativePath`, the part after `/uploads/`.
 *
 * Chat attachments live in a directory per chat and have a row that names their
 * owner; one without a row is refused. `POST /upload` and releases before chat
 * attachments write to the top level and record no owner, so any signed-in account
 * that knows the random name may read those.
 */
export async function mayReadUpload(
  relativePath: string,
  userId: string,
  db: Kysely<Database>
): Promise<boolean> {
  if (!relativePath.includes('/')) return true;
  return (await findAttachmentFileOwner(db, relativePath)) === userId;
}
