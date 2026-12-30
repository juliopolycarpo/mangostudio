/**
 * What one Gemini request takes with its files inline, in either API:
 * https://aistudio.google.com/docs/file-input-methods and
 * https://aistudio.google.com/docs/document-processing
 */

import type { AttachmentLimits } from '../core/attachment-content';

export const GEMINI_ATTACHMENT_LIMITS: AttachmentLimits = {
  pagesPerPdf: 1000,
  documents: { kinds: ['pdf'], base64Bytes: 50_000_000 },
  // The request may hold 100 MB; the rest is for the conversation.
  totalBase64Bytes: 90_000_000,
};
