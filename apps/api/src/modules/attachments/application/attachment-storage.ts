import { mkdirSync } from 'node:fs';
import { rm, rmdir } from 'node:fs/promises';
import { dirname, join, parse } from 'node:path';

import { getConfig } from '../../../lib/config';
import { createDiagnosticLogger } from '../../../lib/logger';
import { resolveContainedPath } from '../../../utils/paths';

const logger = createDiagnosticLogger('attachment-storage');

const FALLBACK_CHAT_TITLE = 'chat';
const FALLBACK_FILE_BASENAME = 'attachment';
const MAX_SAFE_SEGMENT_LENGTH = 80;

export interface AttachmentStoragePathInput {
  chatId: string;
  chatTitle: string;
  attachmentId: string;
  originalName: string;
  extension: string;
  uploadedAt: number;
}

export interface AttachmentStoragePath {
  storedName: string;
  relativePath: string;
  absolutePath: string;
  url: string;
}

export function buildAttachmentStoragePath(
  input: AttachmentStoragePathInput
): AttachmentStoragePath {
  const uploadsDir = getConfig().uploads.dir;
  const safeChatTitle = sanitizePathSegment(input.chatTitle) || FALLBACK_CHAT_TITLE;
  const safeChatId =
    sanitizePathSegment(input.chatId) || input.chatId.replace(/[^A-Za-z0-9_-]/g, '');
  const safeOriginalBase =
    sanitizePathSegment(parse(input.originalName).name) || FALLBACK_FILE_BASENAME;
  const safeExtension = sanitizePathSegment(input.extension).replace(/\./g, '') || 'bin';
  const storedName = `${input.attachmentId}-${safeOriginalBase}.${safeExtension}`;
  const chatDirectory = `${safeChatTitle}_${safeChatId}`;
  const relativePath = `${chatDirectory}/${input.uploadedAt}/${storedName}`;
  const absolutePath = join(uploadsDir, chatDirectory, String(input.uploadedAt), storedName);

  return {
    storedName,
    relativePath,
    absolutePath,
    url: `/uploads/${relativePath}`,
  };
}

export async function writeAttachmentFile(path: string, buffer: ArrayBuffer): Promise<void> {
  mkdirSync(parse(path).dir, { recursive: true });
  await Bun.write(path, buffer);
}

/**
 * Remove a file written by {@link writeAttachmentFile}. A file that is already
 * gone is not an error; any other failure rejects.
 *
 * @example
 * await removeAttachmentFile(storagePath.absolutePath);
 */
export async function removeAttachmentFile(path: string): Promise<void> {
  await rm(path, { force: true });
}

/**
 * Removes the files of deleted attachment rows, and the directories they leave
 * empty. Paths are uploads-relative, as stored in the row; one that points
 * outside the uploads directory is refused. A file that cannot be removed is
 * logged and does not stop the rest.
 *
 * Every attachment row has a file of its own, so no other row can need these.
 *
 * @example
 * const paths = await listChatAttachmentPaths(db, chatId);
 * await deleteChat(chatId, userId, db);
 * await releaseAttachmentFiles(paths);
 */
export async function releaseAttachmentFiles(relativePaths: Iterable<string>): Promise<void> {
  const uploadsDir = getConfig().uploads.dir;
  for (const relativePath of relativePaths) {
    const path = resolveContainedPath(uploadsDir, relativePath);
    if (path === null) {
      logger.warn('release_refused', { relativePath });
      continue;
    }
    try {
      await removeAttachmentFile(path);
    } catch (error) {
      logger.warn('release_failed', {
        relativePath,
        error: error instanceof Error ? error.message : String(error),
      });
      continue;
    }
    await removeEmptyParents(uploadsDir, path);
  }
}

/** Walks up from `path`, stopping at the uploads directory or the first one still in use. */
async function removeEmptyParents(uploadsDir: string, path: string): Promise<void> {
  let directory = dirname(path);
  while (resolveContainedPath(uploadsDir, directory) !== null) {
    try {
      await rmdir(directory);
    } catch {
      return;
    }
    directory = dirname(directory);
  }
}

export function sanitizePathSegment(value: string): string {
  return value
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\x20-\x7E]/g, '')
    .replace(/[\\/\0]/g, ' ')
    .replace(/^\.+/, '')
    .replace(/\s+/g, '-')
    .replace(/[^A-Za-z0-9._-]/g, '')
    .replace(/-+/g, '-')
    .replace(/^[-_.]+|[-_.]+$/g, '')
    .slice(0, MAX_SAFE_SEGMENT_LENGTH);
}
