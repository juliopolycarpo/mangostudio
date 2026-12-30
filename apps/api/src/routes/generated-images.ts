import { realpath } from 'node:fs/promises';
import { extname, relative, sep } from 'node:path';

import { Elysia, status, t } from 'elysia';

import { getDb } from '../db/database';
import { fileEtag, isNotModified, PRIVATE_FILE_CACHE_CONTROL } from '../lib/http-cache';
import { belongsToAnotherAccount } from '../modules/generated-images/infrastructure/generated-image-repository';
import { apiKeyGuard } from '../plugins/api-key-guard';
import { requireAuth } from '../plugins/auth-middleware';
import { resolveContainedPath } from '../utils/paths';

const MIME_BY_EXTENSION = {
  '.avif': 'image/avif',
  '.gif': 'image/gif',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
} as const;

export function resolveGeneratedImagePath(imagesDir: string, requestedPath: string): string | null {
  return resolveContainedPath(imagesDir, requestedPath);
}

function getGeneratedImageContentType(filePath: string): string | undefined {
  const extension = extname(filePath).toLowerCase();
  return MIME_BY_EXTENSION[extension as keyof typeof MIME_BY_EXTENSION];
}

/**
 * The URL that names the file in stored rows. It is read from the file itself, because
 * a disk that ignores case also opens it under another spelling, which has no row and
 * would hide the owner.
 */
async function storedImageUrl(imagesDir: string, filePath: string): Promise<string> {
  const [directory, file] = await Promise.all([realpath(imagesDir), realpath(filePath)]);
  return `/images/${relative(directory, file).split(sep).join('/')}`;
}

/**
 * `GET /images/*`, for a signed-in account or its API key. An image the gallery
 * records for another account is answered like a missing one; one without a recorded
 * owner is served to any account that knows its random name.
 */
export function createGeneratedImageRoutes(imagesDir: string) {
  return new Elysia()
    .use(apiKeyGuard)
    .use(requireAuth)
    .get(
      '/images/*',
      // The 200 body is a file stream, so only the plain-text 404 is declared.
      { response: { 404: t.String() } },
      async ({ params, request, set, user }) => {
        const filePath = resolveGeneratedImagePath(imagesDir, params['*']);
        if (!filePath || !user) return status(404, 'Not found');

        const file = Bun.file(filePath);
        if (!(await file.exists())) return status(404, 'Not found');

        const imageUrl = await storedImageUrl(imagesDir, filePath);
        if (await belongsToAnotherAccount(imageUrl, user.id, getDb())) {
          return status(404, 'Not found');
        }

        const stats = await file.stat();
        const etag = fileEtag(stats);
        set.headers['cache-control'] = PRIVATE_FILE_CACHE_CONTROL;
        set.headers.etag = etag;
        if (isNotModified(request.headers, etag, stats.mtimeMs)) {
          set.status = 304;
          return null;
        }
        const contentType = getGeneratedImageContentType(filePath);
        if (contentType) set.headers['Content-Type'] = contentType;

        return file;
      }
    );
}
