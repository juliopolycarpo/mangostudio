# Image Generation

MangoStudio supports image generation through two paths: the `generate_image` tool (called by models during text chats) and direct generation through `POST /api/generate`, for API clients. The Studio UI uses only the first.

## Architecture

```
Frontend (chat turns, GalleryPage)
    │
    ▼
API Routes
    ├─ POST /api/generate        → Direct image generation
    ├─ GET  /images/:filename      → Serve generated images
    └─ During chat turns           → generate_image tool execution
         │
         ▼
Generation Service (generate-image.ts)
    ├─ Model resolution (type: 'image')
    ├─ Provider image generation
    │
    ▼
Storage (generated-image-storage.ts)
    ├─ File writing to images/ directory
    └─ URL path generation
         │
         ▼
Repository (generated-image-repository.ts)
    ├─ Insert artifact row
    ├─ Query by message IDs
    └─ Gallery pagination
```

## Image Generation Flows

### 1. Tool-based Generation (during chat)

When the `generate_image` tool is invoked during a text chat turn:

1. **Tool detection** — `stream-text-turn.ts` detects the `generate_image` tool call.
2. **Standard tools alongside** — Non-image tools run at the same time as the images, so a tool that asks the user something does not wait for them.
3. **Image planning** — `createGenerateImageToolPlan()` parses the LLM's arguments (prompt, count, quality, model) and user settings.
4. **Per-image streaming** — `generateImagesForToolPlan()` yields per-image outcomes:
   - `image_generation_started` SSE event for each planned image.
   - `image_generation_completed` on success (with URL and metadata).
   - `image_generation_failed` on failure (with error details).
5. **Result summarization** — `summarizeGenerateImageToolResult()` collapses outcomes into a single tool result fed back to the model.
6. **Persistence** — `insertGeneratedImageArtifact()` stores each image's metadata in the `generated_images` table.
   An image made by a sub-agent becomes a part of the parent message and a row for that message too.
7. **UI rendering** — The `GeneratedImagePart` component in the chat feed renders completed images.

### 2. Direct Generation (API clients)

When a client calls the endpoint directly:

1. **Route** — `POST /api/generate` with required `chatId` and `prompt`; optional `model`, `imageQuality`, `referenceImageUrl`, `systemPrompt` and `promptSettings` (`GenerateImageBodySchema`). `referenceImageUrl` names an image the caller uploaded (`/uploads/...`) or a base64 image data URL. Its type is read from the bytes, and a reference that is missing, belongs to another user, is not an image or is not supported by the provider answers 422. Only Gemini takes one.
2. **Prompt composition** — System prompt rules are applied via `prompt-composer.ts`.
3. **Provider call** — `provider.generateImage()` handles the provider-specific API.
4. **Turn persistence** — `persistImageTurn()` creates user message + AI response + image artifacts in one transaction.
5. **Response** — Returns `GenerateImageResult` with both messages for immediate rendering.

## Model Selection

Choose from the image models offered by the configured connector catalog. A catalog entry is not proof of current vendor availability or successful generation: confirm the provider lifecycle and adapter compatibility before relying on a model. No fixed model ID is recommended here.

Image classification uses ID patterns in [`isImageModelId`](../../apps/shared/src/utils/model-detection.ts) (including image-family prefixes and `-image` patterns), not an `imageGeneration` capability flag. The catalog-backed selector filters by the resulting image model type. Consult the current helper when adding a model family.

## Image Sizes

The quality presets `512px`, `1K`, `2K` and `4K` become a size per provider:

| Provider          | Models               | Size sent                                                    |
| ----------------- | -------------------- | ------------------------------------------------------------ |
| OpenAI            | `gpt-image-2` family | `1K` 1024x1024, `2K` 2048x2048, `4K` 2880x2880               |
| OpenAI            | other image models   | 1024x1024                                                    |
| OpenAI-compatible | all                  | 1024x1024, the one size self-hosted servers can be relied on |
| Gemini            | per family           | the preset where the family offers it, else its own default  |

When the size differs from the preset asked for, the tool result says so and the stored image carries the preset that was used. The OpenAI Images API has no field for instructions, so a system prompt is sent at the start of the prompt.

## Generated Image Storage

Images are stored on the filesystem under the configured `images.dir` directory (defaults to `~/.mango/images/`).

**File naming:** `{prefix}-{timestamp}-{uuid}.{ext}`

**Supported formats:** AVIF, GIF, JPEG, PNG, WebP

**URL access:** Images are served via `GET /images/:filename`. The route needs a session or an API key, and an image in the gallery is served to its owner only.

**Reclaiming space:** The files are not tied to their rows by a foreign key, so the API removes them itself. Deleting a chat or an account deletes the files its rows referenced, except any file another row still references. The names to remove are stored in the transaction that deletes the rows, so a hub that stops before the files are gone removes them when it starts. A file that cannot be removed stays on that list and is tried again at the next deletion or start.

Nothing looks for files that no row names. Such a file can come from a turn that died between writing the image and recording it, but it can also belong to a newer database that you put aside to [go back a version](../operations/backup.md#database-copies-made-before-an-update). The API cannot tell the two apart, so it keeps both.

A file counts as referenced when an `/images/<name>` URL appears in one of the columns listed in `IMAGE_REFERENCE_SOURCES` (`apps/api/src/modules/generated-images/infrastructure/image-reference-sources.ts`): `generated_images.imageUrl`; `messages.imageUrl`, `referenceImage`, `text`, `expandedText`, `parts` and `providerState`; the `delta` of a streaming turn's `message_checkpoint_deltas` rows; and `chats.lastProviderState` and `lastContextState`. A schema test fails when a text column is added without being registered there or classified as holding no image URL.

## Gallery

The gallery (`apps/frontend/src/features/gallery/GalleryPage.tsx`) provides:

- **Infinite scroll** — Cursor-based pagination with `IntersectionObserver`.
- **Responsive grid** — 2–4 columns based on viewport width.
- **Image cards** — Lazy-loaded images with gradient overlay on hover showing the prompt.
- **Modal view** — Click to enlarge with download option.
- **Filtering** — Queries by user ID, ordered by creation date descending.

### Gallery Query

```typescript
listGeneratedImagesForGallery(userId, { cursor, limit }, db);
// Returns: GalleryEntry<GalleryItem>[] — up to limit + 1 entries, each { item, source: 'artifact', rowid }
```

The repository returns raw entries, not a page. `listGalleryUseCase` merges them with the legacy image messages under one total order (`createdAt` descending, then source, then `rowid` descending), trims to `limit`, and builds the `{ items, nextCursor }` page. The cursor is `<artifact|message>:<createdAt>:<rowid>`; a bare numeric timestamp from an older server is still accepted, and an empty or malformed cursor is rejected with a 400.

A chat turn stores its rows when it ends. When the hub crashed before that, turn recovery (`recordRecoveredImages()`) stores the rows of the finished images, with the time of their message.

## Generated Images vs Uploads

| Aspect                  | Generated Images     | Uploads (Attachments) |
| ----------------------- | -------------------- | --------------------- |
| **Origin**              | Created by AI models | Uploaded by users     |
| **Storage path**        | `images.dir/`        | `uploads.dir/`        |
| **DB table**            | `generated_images`   | `chat_attachments`    |
| **URL prefix**          | `/images/`           | `/uploads/`           |
| **Gallery**             | Yes                  | No                    |
| **Attachment delivery** | No                   | Yes                   |
