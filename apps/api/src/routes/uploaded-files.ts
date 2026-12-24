/**
 * `GET` and `HEAD /uploads/*`: serves user uploads by resolving each request against the
 * uploads directory, instead of enumerating the directory at startup.
 *
 * This replaced `@elysia/static`. That plugin walks its whole assets directory
 * when it is registered, whatever `alwaysStatic` says — the flag only decides
 * whether the files it found become one route each. The walk lands right after
 * `listen`, before the first request is answered, and it grows with the upload
 * history. Worse, with `alwaysStatic` on (it defaults to
 * `NODE_ENV === 'production'`, so the compiled binary) and fewer files than its
 * route limit, no wildcard is mounted: a file uploaded after startup answered
 * 404 until the next restart.
 */

import { type Context, Elysia, NotFound } from 'elysia';

import { detectFileType } from '../lib/file-type-detector';
import { fileEtag, isNotModified } from '../lib/http-cache';
import {
  hasAcceptedExtension,
  imageExtensionFor,
} from '../modules/attachments/application/attachment-validation';
import { resolveUploadedFile } from '../modules/attachments/application/uploaded-file-resolver';

/**
 * Uploads are written once under unique names, but they are still user files
 * that can be replaced or removed on disk, so they are never `immutable`. A
 * day's freshness plus validators is what the static plugin gave them.
 */
export const UPLOADED_FILE_CACHE_CONTROL = 'public, max-age=86400';

/** Leading bytes read to detect a type; `file-type` samples about this much. */
const TYPE_DETECTION_BYTES = 4100;

/**
 * The image type found in the file's leading bytes, or null when they are not an
 * accepted image.
 */
async function detectStoredImageType(filePath: string): Promise<string | null> {
  const head = await Bun.file(filePath).slice(0, TYPE_DETECTION_BYTES).arrayBuffer();
  const detected = await detectFileType(head);
  return detected && imageExtensionFor(detected.mime) ? detected.mime : null;
}

/**
 * The `GET` and `HEAD /uploads/*` routes over `uploadsDir`. `HEAD` answers the
 * status and headers `GET` would, with no body.
 *
 * Construction touches no files, so startup cost does not depend on how many
 * uploads exist. Each response carries a size/mtime `ETag`, `Last-Modified`
 * and `Cache-Control`, and a matching conditional request answers 304. A miss
 * throws `NotFound`, which the app answers exactly as it did for the plugin.
 *
 * Older releases stored images under the client's extension. A file whose
 * extension is not an accepted upload type is therefore typed from its bytes,
 * and downloads as `application/octet-stream` when those are not an image.
 *
 * @example
 * const app = new Elysia().use(createUploadedFileRoutes(getConfig().uploads.dir));
 */
export function createUploadedFileRoutes(uploadsDir: string) {
  // One handler for both methods: HEAD must carry exactly the status and headers
  // GET would, and Bun drops the body of a HEAD response itself.
  const serveUpload = async ({
    params,
    request,
    set,
  }: Pick<Context, 'request' | 'set'> & { params: { '*': string } }) => {
    const file = await resolveUploadedFile(uploadsDir, params['*']);
    if (!file) throw new NotFound();

    const etag = fileEtag(file.stats);
    set.headers['cache-control'] = UPLOADED_FILE_CACHE_CONTROL;
    set.headers.etag = etag;
    set.headers['last-modified'] = file.stats.mtime.toUTCString();
    set.headers['x-content-type-options'] = 'nosniff';

    if (!hasAcceptedExtension(file.filePath)) {
      // Never a 304: browsers keep the cached Content-Type on one, so a copy
      // cached under the old type would survive revalidation.
      const imageType = await detectStoredImageType(file.filePath);
      if (!imageType) set.headers['content-disposition'] = 'attachment';
      return Bun.file(file.filePath, { type: imageType ?? 'application/octet-stream' });
    }

    if (isNotModified(request.headers, etag, file.stats.mtimeMs)) {
      set.status = 304;
      return null;
    }
    return Bun.file(file.filePath);
  };
  return new Elysia().get('/uploads/*', serveUpload).head('/uploads/*', serveUpload);
}
