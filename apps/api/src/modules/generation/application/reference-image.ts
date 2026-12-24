/** Turns the `referenceImageUrl` of a direct image generation into bytes for the provider. */

import { readFile } from 'node:fs/promises';

import type { Kysely } from 'kysely';

import type { Database } from '../../../db/types';
import { getConfig } from '../../../lib/config';
import { detectFileType } from '../../../lib/file-type-detector';
import type { AIProvider, ReferenceImage } from '../../../services/providers/types';
import { resolveUploadedFile } from '../../attachments/application/uploaded-file-resolver';
import { findAttachmentFileOwner } from '../../attachments/infrastructure/attachment-repository';

const UPLOADS_PREFIX = '/uploads/';
const IMAGE_DATA_URL = /^data:image\/[a-z0-9.+-]+;base64,([a-z0-9+/]+=*)$/i;
const MAX_REPORTED_URL_LENGTH = 120;

/** The caller named a reference image that cannot be sent; the message says why. */
export class UnusableReferenceImageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnusableReferenceImageError';
  }
}

/**
 * Loads the image `url` names: an upload the user may read, or an image data URL.
 *
 * The type comes from the bytes. Every reference that cannot be sent throws, so
 * the image is never generated without the reference the caller asked for. An
 * upload of somebody else is reported like a missing one.
 *
 * @example
 * const referenceImage = await loadReferenceImage(
 *   { url: '/uploads/1710000000000-1.png', userId, provider },
 *   db
 * );
 */
export async function loadReferenceImage(
  input: {
    url: string;
    userId: string;
    provider: Pick<AIProvider, 'providerType' | 'referenceImageTypes'>;
  },
  db: Kysely<Database>
): Promise<ReferenceImage> {
  const acceptedTypes = input.provider.referenceImageTypes;
  if (!acceptedTypes) {
    throw new UnusableReferenceImageError(
      `The ${input.provider.providerType} provider does not support reference images.`
    );
  }

  const bytes = await readReferenceBytes(input.url, input.userId, db);
  const detected = bytes && (await detectFileType(bytes));
  if (!bytes || !detected?.mime.startsWith('image/')) {
    throw new UnusableReferenceImageError(
      'referenceImageUrl: expected: an image you uploaded (/uploads/...) or a base64 image data URL' +
        ` | received: ${input.url.slice(0, MAX_REPORTED_URL_LENGTH)}`
    );
  }
  if (!acceptedTypes.includes(detected.mime)) {
    throw new UnusableReferenceImageError(
      `referenceImageUrl: expected: ${acceptedTypes.join(', ')} | received: ${detected.mime}`
    );
  }
  return { mimeType: detected.mime, base64: bytes.toString('base64') };
}

async function readReferenceBytes(
  url: string,
  userId: string,
  db: Kysely<Database>
): Promise<Buffer | null> {
  const inlineData = IMAGE_DATA_URL.exec(url)?.[1];
  if (inlineData) return Buffer.from(inlineData, 'base64');
  if (!url.startsWith(UPLOADS_PREFIX)) return null;

  const relativePath = url.slice(UPLOADS_PREFIX.length);
  if (!(await mayReadUpload(relativePath, userId, db))) return null;
  const file = await resolveUploadedFile(getConfig().uploads.dir, relativePath);
  return file && readFile(file.filePath);
}

/**
 * Chat attachments live in a directory per chat and have a row that names their
 * owner. `POST /upload` writes to the top level and records no owner.
 */
async function mayReadUpload(
  relativePath: string,
  userId: string,
  db: Kysely<Database>
): Promise<boolean> {
  if (!relativePath.includes('/')) return true;
  return (await findAttachmentFileOwner(db, relativePath)) === userId;
}
