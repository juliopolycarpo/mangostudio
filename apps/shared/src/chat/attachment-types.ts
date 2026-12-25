/**
 * The files a chat takes, by MIME type, with the extensions each may have.
 *
 * The hub checks an upload against these by content and extension. The browser
 * uses them only to say what the file chooser should offer, through
 * {@link CHAT_ATTACHMENT_ACCEPT}.
 */
export const ATTACHMENT_IMAGE_EXTENSIONS = {
  'image/jpeg': ['jpg', 'jpeg'],
  'image/png': ['png'],
  'image/gif': ['gif'],
  'image/webp': ['webp'],
  'image/avif': ['avif'],
  'image/heic': ['heic', 'heif'],
  'image/heif': ['heic', 'heif'],
} as const;

export const ATTACHMENT_TEXT_EXTENSIONS = {
  'text/plain': ['txt'],
  'text/markdown': ['md', 'markdown'],
  'text/csv': ['csv'],
  'application/json': ['json'],
} as const;

export const ATTACHMENT_PDF_EXTENSIONS = { 'application/pdf': ['pdf'] } as const;

/** Largest file the hub stores, in megabytes. */
export const CHAT_ATTACHMENT_MAX_SIZE_MB = 20;

/** {@link CHAT_ATTACHMENT_MAX_SIZE_MB} in bytes, to compare with a file's `size`. */
export const CHAT_ATTACHMENT_MAX_SIZE_BYTES = CHAT_ATTACHMENT_MAX_SIZE_MB * 1024 * 1024;

const BY_MIME: Record<string, readonly string[]> = {
  ...ATTACHMENT_IMAGE_EXTENSIONS,
  ...ATTACHMENT_PDF_EXTENSIONS,
  ...ATTACHMENT_TEXT_EXTENSIONS,
};

/**
 * The `accept` value of a file input for chat attachments. Both forms are listed:
 * phones filter by MIME type, and a desktop often knows no type for `.md`.
 */
export const CHAT_ATTACHMENT_ACCEPT = [
  ...Object.keys(BY_MIME),
  ...new Set(Object.values(BY_MIME).flatMap((extensions) => extensions.map((ext) => `.${ext}`))),
].join(',');
