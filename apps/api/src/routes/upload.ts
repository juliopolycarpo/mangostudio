/**
 * Upload route: handles file uploads using Elysia body parsing and Bun.write.
 * Includes robust file validation using magic bytes detection.
 */

import { join } from 'node:path';

import { UploadChatAttachmentResponseSchema } from '@mangostudio/shared/chat';
import { ApiErrorResponseSchema, ERROR_CODES } from '@mangostudio/shared/errors';
import { type Elysia, status, t } from 'elysia';

import { getDb } from '../db/database';
import { getConfig } from '../lib/config';
import { detectFileType, registerFileTypeDetector } from '../lib/file-type-detector';
import { writeAttachmentFile } from '../modules/attachments/application/attachment-storage';
import {
  CHAT_ATTACHMENT_MAX_SIZE,
  IMAGE_MIME_TYPES,
  imageExtensionFor,
  InvalidAttachmentError,
  validateChatAttachmentFile,
} from '../modules/attachments/application/attachment-validation';
import { storeChatAttachment } from '../modules/attachments/application/store-chat-attachment';
import { getById } from '../modules/chats/infrastructure/chat-repository';
import { requireAuth } from '../plugins/auth-middleware';

// `t.File({ type })` below cannot verify bytes until Elysia has a detector,
// and rejects every typed upload with 422 while it does not have one.
registerFileTypeDetector();

const UPLOADS_DIR = getConfig().uploads.dir;

export const uploadRoutes = (app: Elysia) =>
  app.group('/upload', (app) =>
    app
      .use(requireAuth)
      /** Upload a single image file. */
      .post(
        '/',
        {
          body: t.Object({
            image: t.File({ type: 'image/*', maxSize: CHAT_ATTACHMENT_MAX_SIZE }),
          }),
          response: {
            200: t.Object({ imageUrl: t.String() }),
            400: ApiErrorResponseSchema,
          },
        },
        async ({ body }) => {
          const buffer = await body.image.arrayBuffer();

          // Validate file content using magic bytes
          const fileType = await detectFileType(buffer);
          if (!fileType) {
            return status(400, {
              error: 'Invalid file: cannot determine file type',
              code: ERROR_CODES.VALIDATION,
            });
          }

          const extension = imageExtensionFor(fileType.mime);
          if (!extension) {
            return status(400, {
              error: `Invalid file type: ${fileType.mime}. Allowed types: ${IMAGE_MIME_TYPES.join(', ')}`,
              code: ERROR_CODES.VALIDATION,
            });
          }

          // Named from the detected type: the client's file name is never trusted.
          const uniqueSuffix = `${Date.now()}-${Math.round(Math.random() * 1e9)}`;
          const filename = `${uniqueSuffix}.${extension}`;
          const filePath = join(UPLOADS_DIR, filename);

          await writeAttachmentFile(filePath, buffer);

          const imageUrl = `/uploads/${filename}`;
          return { imageUrl };
        }
      )

      /** Upload a chat-scoped attachment file. */
      .post(
        '/chat',
        {
          body: t.Object({
            chatId: t.String(),
            file: t.File({ maxSize: CHAT_ATTACHMENT_MAX_SIZE }),
          }),
          response: {
            200: UploadChatAttachmentResponseSchema,
            400: ApiErrorResponseSchema,
            404: ApiErrorResponseSchema,
          },
        },
        async ({ body, user }) => {
          const db = getDb();
          const chat = await getById(body.chatId, db);
          const userId = user?.id ?? '';

          if (chat?.userId !== userId) {
            return status(404, { error: 'Chat not found', code: ERROR_CODES.NOT_FOUND });
          }

          try {
            const { buffer, mimeType, extension, kind } = await validateChatAttachmentFile(
              body.file
            );
            const attachment = await storeChatAttachment(
              { data: buffer, mimeType, originalName: body.file.name, extension, kind },
              { db, userId, chatId: chat.id, chatTitle: chat.title }
            );

            return { attachment };
          } catch (err) {
            if (err instanceof InvalidAttachmentError) {
              return status(400, { error: err.message, code: ERROR_CODES.VALIDATION });
            }
            throw err;
          }
        }
      )
  );
