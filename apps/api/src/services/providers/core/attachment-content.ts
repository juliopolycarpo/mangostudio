import type { ModelCapabilities, ProviderRuntimeAttachment } from '../types';

export type ProviderSupportedAttachmentKind = 'image' | 'pdf' | 'text';

/** What the request format of one provider can carry, whatever the model accepts. */
export interface AttachmentRoute {
  readonly kinds: readonly ProviderSupportedAttachmentKind[];
  /** Image types the vendor documents; it rejects a request holding any other. */
  readonly imageTypes: readonly string[];
  /** What the vendor takes in one request; it rejects the whole request above any of these. */
  readonly limits?: AttachmentLimits;
  /**
   * Set where many models take no files: a model the catalog says nothing about
   * then gets the note instead of a file that could fail the turn.
   */
  readonly knownModelsOnly?: boolean;
}

export interface AttachmentLimits {
  /** Largest single image, counted in base64 as the vendors do. */
  readonly imageBase64Bytes?: number;
  /** Longest side of an image; some vendors lower it for a request with many images. */
  readonly imageSidePixels?: (imageCount: number) => number;
  /** Squares of 32 by 32 pixels it takes to cover one image, as OpenAI counts its size. */
  readonly imagePatches?: number;
  /** Pages of all PDFs together. Also refuses encrypted PDFs, which have no readable pages. */
  readonly pdfPages?: number;
  /** Pages of each PDF on its own. */
  readonly pagesPerPdf?: number;
  /** All files of these kinds together, in base64. */
  readonly documents?: {
    readonly kinds: ReadonlyArray<'pdf' | 'text'>;
    readonly base64Bytes: number;
  };
  /** Bytes of all text files together. */
  readonly textBytes?: number;
  /** All files together, in base64. Leave room for the rest of the request. */
  readonly totalBase64Bytes?: number;
}

/** The attachments of one message, split by the one rule for requests and notes. */
export interface SelectedAttachments {
  readonly sent: ReadonlyArray<{
    readonly attachment: ProviderRuntimeAttachment;
    readonly kind: ProviderSupportedAttachmentKind;
  }>;
  /** One line for the model per attachment that stays out, with the reason. */
  readonly notes: readonly string[];
}

/** https://developers.openai.com/api/docs/guides/images-vision */
export const OPENAI_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const;

export function attachmentToBase64(attachment: ProviderRuntimeAttachment): string {
  return Buffer.from(attachment.bytes).toString('base64');
}

export function attachmentToDataUrl(attachment: ProviderRuntimeAttachment): string {
  return `data:${attachment.mimeType};base64,${attachmentToBase64(attachment)}`;
}

/**
 * Decides which attachments of a message go into its request, and writes the note
 * for each one that does not.
 *
 * // Usage: const { sent, notes } = selectAttachments(req.attachments, req.modelCapabilities, route);
 */
export function selectAttachments(
  attachments: readonly ProviderRuntimeAttachment[] | undefined = [],
  capabilities: ModelCapabilities | undefined,
  route: AttachmentRoute
): SelectedAttachments {
  const sent: Array<SelectedAttachments['sent'][number]> = [];
  const notes: string[] = [];
  const used: UsedLimits = {
    pdfPages: 0,
    textBytes: 0,
    documentBase64Bytes: 0,
    totalBase64Bytes: 0,
  };
  const imageCount = attachments.filter(
    (attachment) => getAttachmentSupportKind(attachment) === 'image'
  ).length;

  for (const attachment of attachments) {
    const kind = getAttachmentSupportKind(attachment);
    const reason = kind
      ? (unsupportedAttachmentReason(attachment, kind, capabilities, route) ??
        exceededLimitReason(attachment, kind, route.limits ?? {}, used, imageCount))
      : 'this attachment type is not supported';
    if (!kind || reason) {
      notes.push(`[Attachment ${describeAttachment(attachment)} was not sent because ${reason}.]`);
      continue;
    }
    sent.push({ attachment, kind });
    if (kind === 'pdf') used.pdfPages += attachment.pdf?.pages ?? 0;
    if (kind === 'text') used.textBytes += attachment.bytes.byteLength;
    if (isLimitedDocument(kind, route.limits)) {
      used.documentBase64Bytes += base64Length(attachment);
    }
    used.totalBase64Bytes += base64Length(attachment);
  }
  return { sent, notes };
}

/** Puts the notes about unsent attachments after the prompt they came with. */
export function appendAttachmentNotes(prompt: string, notes: readonly string[]): string {
  return [
    ...(prompt.trim() || notes.length === 0 ? [prompt] : []),
    ...(notes.length > 0 ? [notes.join('\n')] : []),
  ].join('\n\n');
}

/**
 * Adds a line per attachment to an earlier message, for a request that replays
 * the message as text. The files are not sent again: every later request would
 * carry and bill them, also to a provider chosen after they were attached, and
 * one file a vendor rejects would fail every turn that follows.
 *
 * // Usage: appendReplayedAttachmentNames('Review this', attachmentsOfMessage)
 */
export function appendReplayedAttachmentNames(
  text: string,
  attachments: ReadonlyArray<
    Pick<ProviderRuntimeAttachment, 'originalName' | 'mimeType' | 'sizeBytes'>
  >
): string {
  if (attachments.length === 0) return text;
  const names = attachments
    .map(
      (attachment) =>
        `[The user attached ${describeAttachment(attachment)} to this message. The file is not included here.]`
    )
    .join('\n');
  return text.trim().length > 0 ? `${text}\n\n${names}` : names;
}

/** Names a file for the model. // Usage: '"report.pdf" (application/pdf, 1024 bytes)' */
function describeAttachment(
  attachment: Pick<ProviderRuntimeAttachment, 'originalName' | 'mimeType' | 'sizeBytes'>
): string {
  return `${JSON.stringify(attachment.originalName)} (${attachment.mimeType}, ${attachment.sizeBytes} bytes)`;
}

function getAttachmentSupportKind(
  attachment: ProviderRuntimeAttachment
): ProviderSupportedAttachmentKind | undefined {
  if (attachment.kind === 'image' || attachment.mimeType.startsWith('image/')) return 'image';
  if (attachment.kind === 'pdf' || attachment.mimeType === 'application/pdf') return 'pdf';
  if (attachment.kind === 'text' || isTextLikeMimeType(attachment.mimeType)) return 'text';
  return undefined;
}

/**
 * Why an attachment cannot go to this model at all, or null when it can.
 *
 * Without `capabilities` nothing is known about the model. That is no reason to
 * withhold a file: it is sent, and the vendor decides, unless the route asks for
 * a known model.
 */
function unsupportedAttachmentReason(
  attachment: ProviderRuntimeAttachment,
  kind: ProviderSupportedAttachmentKind,
  capabilities: ModelCapabilities | undefined,
  route: AttachmentRoute
): string | null {
  const label = kind === 'pdf' ? 'PDF' : kind;
  if (!route.kinds.includes(kind)) {
    return `MangoStudio does not send ${label} attachments to this provider`;
  }
  if (kind === 'image' && !route.imageTypes.includes(attachment.mimeType)) {
    return `this provider does not accept ${attachment.mimeType} images`;
  }
  if (!capabilities && !route.knownModelsOnly) return null;

  const accepted = {
    image: capabilities?.imageInput,
    pdf: capabilities?.pdfInput,
    text: capabilities?.textFileInput,
  }[kind];
  if (accepted === undefined) {
    return `MangoStudio does not know whether this model accepts ${label} attachments`;
  }
  return accepted ? null : `this model does not support ${label} attachments`;
}

/** What the attachments chosen so far already take of a request's limits. */
interface UsedLimits {
  pdfPages: number;
  textBytes: number;
  documentBase64Bytes: number;
  totalBase64Bytes: number;
}

/** Whether a file counts against {@link AttachmentLimits.documents}. */
function isLimitedDocument(
  kind: ProviderSupportedAttachmentKind,
  limits: AttachmentLimits | undefined
): boolean {
  return kind !== 'image' && (limits?.documents?.kinds.includes(kind) ?? false);
}

/**
 * Which limit of the vendor an attachment would break, or null. A size or page
 * count that could not be read breaks none: the vendor decides.
 */
function exceededLimitReason(
  attachment: ProviderRuntimeAttachment,
  kind: ProviderSupportedAttachmentKind,
  limits: AttachmentLimits,
  used: UsedLimits,
  imageCount: number
): string | null {
  const base64Bytes = base64Length(attachment);
  const {
    imageBase64Bytes = Infinity,
    imagePatches = Infinity,
    pdfPages = Infinity,
    pagesPerPdf = Infinity,
    textBytes = Infinity,
    totalBase64Bytes = Infinity,
  } = limits;

  if (kind === 'image') {
    if (base64Bytes > imageBase64Bytes) {
      return `this provider accepts images of at most ${formatFileMegabytes(imageBase64Bytes)}`;
    }
    const side = limits.imageSidePixels?.(imageCount) ?? Infinity;
    const { width = 0, height = 0 } = attachment.imageSize ?? {};
    if (Math.max(width, height) > side) {
      return `it measures ${width}x${height} pixels and this provider accepts at most ${side} per side in this message`;
    }
    if (countImagePatches(width, height) > imagePatches) {
      return `it measures ${width}x${height} pixels and this model accepts at most ${Math.floor((imagePatches * PATCH_SIDE_PIXELS ** 2) / 1_000_000)} megapixels`;
    }
  }
  if (kind === 'pdf' && (attachment.pdf?.pages ?? 0) > pagesPerPdf) {
    return `it has ${attachment.pdf?.pages} pages and this provider accepts at most ${pagesPerPdf} in a PDF`;
  }
  if (kind === 'pdf' && limits.pdfPages !== undefined) {
    if (attachment.pdf?.encrypted) return 'this provider does not accept encrypted PDF files';
    if (used.pdfPages + (attachment.pdf?.pages ?? 0) > pdfPages) {
      return `this model accepts at most ${pdfPages} PDF pages in one message`;
    }
  }
  if (kind === 'text' && used.textBytes + attachment.bytes.byteLength > textBytes) {
    return "the text files of this message do not fit in this model's context window";
  }
  const { documents } = limits;
  if (
    documents &&
    isLimitedDocument(kind, limits) &&
    used.documentBase64Bytes + base64Bytes > documents.base64Bytes
  ) {
    const kinds = documents.kinds.map((limited) => (limited === 'pdf' ? 'PDF' : limited));
    return `this provider accepts at most ${formatFileMegabytes(documents.base64Bytes)} of ${kinds.join(' and ')} files in one message`;
  }
  if (used.totalBase64Bytes + base64Bytes > totalBase64Bytes) {
    return `this provider accepts at most ${formatFileMegabytes(totalBase64Bytes)} of files in one message`;
  }
  return null;
}

const PATCH_SIDE_PIXELS = 32;
/** A longer side is scaled down to this before the patches are counted. */
const PATCHED_IMAGE_MAX_SIDE = 65_535;

/**
 * https://developers.openai.com/api/docs/guides/images-vision#patch-based-image-tokenization
 * // Usage: countImagePatches(1024, 1024) // 1024
 */
function countImagePatches(width: number, height: number): number {
  const scale = Math.min(1, PATCHED_IMAGE_MAX_SIDE / Math.max(width, height, 1));
  const patches = (side: number) => Math.ceil(Math.round(side * scale) / PATCH_SIDE_PIXELS);
  return patches(width) * patches(height);
}

/** Length of the file once encoded, without encoding it. */
function base64Length({ bytes }: ProviderRuntimeAttachment): number {
  return Math.ceil(bytes.byteLength / 3) * 4;
}

/** A base64 limit as the size of the file itself. // Usage: formatFileMegabytes(10_000_000) // '7.5 MB' */
function formatFileMegabytes(base64Bytes: number): string {
  return `${Math.floor((base64Bytes * 3) / 4 / 100_000) / 10} MB`;
}

function isTextLikeMimeType(mimeType: string): boolean {
  return (
    mimeType.startsWith('text/') ||
    mimeType === 'application/json' ||
    mimeType === 'application/x-ndjson'
  );
}
