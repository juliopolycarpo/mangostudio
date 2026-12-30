# Attachments

MangoStudio supports uploading files as chat attachments and delivering them to AI providers during generation.

## Supported File Types

| Kind      | Extensions                            | Max Size |
| --------- | ------------------------------------- | -------- |
| **Image** | JPEG, PNG, GIF, WebP, AVIF, HEIC/HEIF | 20 MB    |
| **PDF**   | PDF                                   | 20 MB    |
| **Text**  | Plain text, Markdown, CSV, JSON       | 20 MB    |

## Upload Flow

```
Browser (Attach button, paste or drop)
    │
    ▼
POST /api/upload/chat   (chatId, file)
    ├─ Auth check (requireAuth)
    ├─ File validation (attachment-validation.ts)
    │   ├─ MIME detection (file-type library)
    │   ├─ Magic byte verification
    │   ├─ Extension/MIME consistency check
    │   ├─ Size validation (≤ 20 MB)
    │   └─ UTF-8 validation (for text files)
    │
    ▼
Storage (attachment-storage.ts)
    ├─ Sanitize filename (NFKD normalization, path traversal protection)
    ├─ Build path: {uploadsDir}/{chatTitle}_{chatId}/{date}/{id}-{name}.{ext}
    └─ Bun.write() to disk
        │
        ▼
Repository (attachment-repository.ts)
    └─ insertChatAttachment() → row in chat_attachments table
```

Before the request, the composer refuses an empty file and one over 20 MB, names it, and uploads the
others. The hub checks again: the route schema answers 422 with a sentence that names the limit.

## Validation Details

`validateChatAttachmentFile()` in `attachment-validation.ts`:

1. **Empty check** — Rejects zero-byte files.
2. **Size check** — Rejects files over 20 MB (`CHAT_ATTACHMENT_MAX_SIZE_BYTES`).
3. **Type detection** — Uses `file-type` to detect MIME from magic bytes.
4. **Kind classification** — Maps to `image`, `pdf`, or `text` kind.
5. **Extension assertion** — Validates the file extension matches the detected kind.
6. **UTF-8 check** — For text files, verifies no null bytes and valid UTF-8 encoding.

## Path Sanitization

`buildAttachmentStoragePath()` constructs deterministic, safe file paths:

```
{uploadsDir}/{sanitizedChatTitle}_{chatId}/{uploadedAt}/{attachmentId}-{safeOriginalName}.{ext}
```

`sanitizePathSegment()` applies:

- NFKD Unicode normalization (strips diacritics)
- Replaces null bytes, backslashes, and path separators
- Collapses whitespace and hyphens
- Trims leading/trailing separators
- Truncates to 80 characters

## Turn Linking

Attachments are associated with chat messages via the `linkAttachmentsToMessage()` repository method:

1. Upload creates a row with `messageId: null`.
2. When a message is sent, `linkAttachmentsToMessage()` assigns the message ID.
3. Re-linking is idempotent — linking to the same message is a no-op.
4. Re-linking to a different message is not allowed (attachment is consumed).

## Provider Delivery

At generation time, `resolveProviderRuntimeAttachments()` in `runtime-attachment-resolver.ts`:

1. Validates all attachment IDs exist and belong to the user/chat.
2. Reads file bytes from disk via `Bun.file()`.
3. Reads what vendors limit (`attachment-facts.ts`): the pixels of an image, and the page count and encryption of a PDF. A value that cannot be read is left out.
4. Returns `ProviderRuntimeAttachment[]` with `id`, `originalName`, `mimeType`, `sizeBytes`, `kind`, `bytes`, and `imageSize` or `pdf`.

### Provider Support

`selectAttachments()` in `attachment-content.ts` decides, for the request and for the note about what
was left out. A file is sent when all of these hold:

1. The provider's request format carries its kind (`AttachmentRoute.kinds`):

   | Provider                    | Image | PDF | Text |
   | --------------------------- | ----- | --- | ---- |
   | OpenAI (Responses)          | yes   | yes | yes  |
   | Gemini                      | yes   | yes | yes  |
   | Anthropic                   | yes   | yes | yes  |
   | ChatGPT                     | yes   | no  | no   |
   | DeepSeek, OpenAI-compatible | yes   | no  | no   |

2. For an image, the vendor documents its type (`AttachmentRoute.imageTypes`). OpenAI, ChatGPT,
   Anthropic, DeepSeek and OpenAI-compatible endpoints take PNG, JPEG, WebP and GIF; Gemini takes PNG, JPEG, WebP, HEIC and HEIF, and GIF in agent turns.
3. The model accepts the kind: `imageInput`, `pdfInput` or `textFileInput` in `ModelCapabilities`.
4. The file fits the vendor's limits for one request (`AttachmentRoute.limits`), counted together with
   the files before it. A vendor rejects the whole request over a limit, so the file stays out instead:

   | Provider  | Limits                                                                                                                                                                                    |
   | --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
   | Anthropic | Image: 7.5 MB and 8000 pixels per side. PDFs: 600 pages together, 100 on a model with a context window below 1M tokens, none encrypted. Text files: the context window. All files: 75 MB. |
   | DeepSeek  | Image: 8192 pixels per side, 4096 in a message with 15 or more images. All files: 31.4 MB.                                                                                                |
   | OpenAI    | Image: 30 megapixels on `gpt-6-astra` and the GPT-5.6 models. PDF and text files: 50 MB together. All files: 375 MB.                                                                      |
   | Gemini    | PDFs: 1000 pages each, 37.5 MB together. All files: 67.5 MB.                                                                                                                              |

   The totals are below the vendor's request size (128 MB, 48 MiB, 512 MB and 100 MB, with files in
   base64) to leave room for the conversation. OpenAI counts the image limit as 30,000 patches of 32 by 32
   pixels. Earlier OpenAI models scale a larger image down, and for later ones OpenAI does not document what
   happens, so the file is sent. No limits are documented for the ChatGPT backend, and those of an
   OpenAI-compatible endpoint are its own, so MangoStudio checks none there.

`ModelCapabilities` come from the in-memory model catalog, which is empty after a restart. A turn with
attachments loads it before it decides. When the catalog still has no entry for the model, nothing is
known about it, so the file is sent and the vendor decides.

DeepSeek and OpenAI-compatible endpoints also serve text-only models, which fail a turn that has an
image. They get one only for a model known to take it (`AttachmentRoute.knownModelsOnly`): DeepSeek's
Flash models, and models whose endpoint says so in its model list, as OpenRouter
(`architecture.input_modalities`) and Mistral (`capabilities.vision`) do. Any other model gets the note.

### Tool Loop

The turn's first request carries the files. OpenAI and Gemini continue it by cursor. Anthropic, DeepSeek,
OpenAI-compatible and ChatGPT requests are replayed on every tool step from the turn's own state, files
included and unchanged, so the model keeps seeing them and a cached prefix still matches. That state is
never written to the database. When a server reports no token usage, the context estimate leaves out files
in base64.

### Fallback Notes

When a file is not sent, a note in the user prompt says which one and why:

```
[Attachment "report.pdf" (application/pdf, 1024 bytes) was not sent because MangoStudio does not send PDF attachments to this provider.]
```

This ensures the model is aware of the attachment's presence even if it cannot process the content.

### Earlier Attachments

A file is sent with the turn it was attached to. OpenAI and Gemini keep it on their side while the
cursor lives (see [Continuation](../architecture/continuation.md)). When the stored history is sent
instead, to any provider or to the model that writes a compaction summary, the message names the file:

```
[The user attached "report.pdf" (application/pdf, 1024 bytes) to this message. The file is not included here.]
```

The bytes are not sent again. Every later request would carry and bill them, a provider chosen
mid-chat would receive files the user gave to another one, and a file the vendor rejects would fail
every turn that follows. To ask about an earlier file, attach it again.

## Database Schema

`chat_attachments` table:

| Column         | Type            | Purpose                  |
| -------------- | --------------- | ------------------------ |
| `id`           | text (PK)       | Attachment ID            |
| `userId`       | text            | Owner                    |
| `chatId`       | text            | Parent chat              |
| `messageId`    | text (nullable) | Linked message           |
| `originalName` | text            | Original filename        |
| `path`         | text            | Storage path             |
| `mimeType`     | text            | Detected MIME            |
| `sizeBytes`    | integer         | File size                |
| `kind`         | text            | `image` / `pdf` / `text` |
| `uploadedAt`   | text            | ISO timestamp            |
| `createdAt`    | text            | ISO timestamp            |

## Frontend

Attachments are rendered in the chat feed via `MessageParts.tsx`. Uploaded images display as thumbnails, other files show as icon + filename cards. The composer takes files from its Attach button (`AttachFilesButton.tsx`), from a paste and from a drop, all through `useComposerAttachments`, and shows them until the message is sent. The accepted types and the size limit are in `apps/shared/src/chat/attachment-types.ts`, which the hub's validation reads too.
