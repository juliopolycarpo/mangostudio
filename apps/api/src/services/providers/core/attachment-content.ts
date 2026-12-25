import type { ModelCapabilities, ProviderRuntimeAttachment } from '../types';

export type ProviderSupportedAttachmentKind = 'image' | 'pdf' | 'text';

/** What the request format of one provider can carry, whatever the model accepts. */
export interface AttachmentRoute {
  readonly kinds: readonly ProviderSupportedAttachmentKind[];
  /** Image types the vendor documents; it rejects a request holding any other. */
  readonly imageTypes: readonly string[];
}

const NO_ATTACHMENTS: AttachmentRoute = { kinds: [], imageTypes: [] };

/** https://developers.openai.com/api/docs/guides/images-vision */
export const OPENAI_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const;

export function attachmentToBase64(attachment: ProviderRuntimeAttachment): string {
  return Buffer.from(attachment.bytes).toString('base64');
}

export function attachmentToDataUrl(attachment: ProviderRuntimeAttachment): string {
  return `data:${attachment.mimeType};base64,${attachmentToBase64(attachment)}`;
}

export function isAttachmentSupportedByProvider(
  attachment: ProviderRuntimeAttachment,
  capabilities: ModelCapabilities | undefined,
  route: AttachmentRoute
): boolean {
  return unsupportedAttachmentReason(attachment, capabilities, route) === null;
}

export function unsupportedAttachmentNotes(
  attachments: readonly ProviderRuntimeAttachment[] | undefined,
  capabilities: ModelCapabilities | undefined,
  route: AttachmentRoute = NO_ATTACHMENTS
): string[] {
  return (attachments ?? []).flatMap((attachment) => {
    const reason = unsupportedAttachmentReason(attachment, capabilities, route);
    return reason === null
      ? []
      : [`[Attachment ${describeAttachment(attachment)} was not sent because ${reason}.]`];
  });
}

export function appendAttachmentFallbackNotes(
  prompt: string,
  attachments: readonly ProviderRuntimeAttachment[] | undefined,
  capabilities: ModelCapabilities | undefined
): string {
  const notes = unsupportedAttachmentNotes(attachments, capabilities);
  if (notes.length === 0) return prompt;

  const noteText = notes.join('\n');
  return prompt.trim().length > 0 ? `${prompt}\n\n${noteText}` : noteText;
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

export function getAttachmentSupportKind(
  attachment: ProviderRuntimeAttachment
): ProviderSupportedAttachmentKind | undefined {
  if (attachment.kind === 'image' || attachment.mimeType.startsWith('image/')) return 'image';
  if (attachment.kind === 'pdf' || attachment.mimeType === 'application/pdf') return 'pdf';
  if (attachment.kind === 'text' || isTextLikeMimeType(attachment.mimeType)) return 'text';
  return undefined;
}

/**
 * Why an attachment stays out of the request, or null when it is sent.
 *
 * The one rule for both the request and the note about what was left out, so the
 * two cannot disagree. Without `capabilities` nothing is known about the model,
 * which is no reason to withhold a file: it is sent, and the vendor decides.
 */
function unsupportedAttachmentReason(
  attachment: ProviderRuntimeAttachment,
  capabilities: ModelCapabilities | undefined,
  route: AttachmentRoute
): string | null {
  const kind = getAttachmentSupportKind(attachment);
  if (!kind) return 'this attachment type is not supported';

  const label = kind === 'pdf' ? 'PDF' : kind;
  if (!route.kinds.includes(kind)) {
    return `MangoStudio does not send ${label} attachments to this provider`;
  }
  if (kind === 'image' && !route.imageTypes.includes(attachment.mimeType)) {
    return `this provider does not accept ${attachment.mimeType} images`;
  }
  if (!capabilities) return null;

  const accepted = {
    image: capabilities.imageInput,
    pdf: capabilities.pdfInput,
    text: capabilities.textFileInput,
  }[kind];
  if (accepted === undefined) {
    return `MangoStudio does not know whether this model accepts ${label} attachments`;
  }
  return accepted ? null : `this model does not support ${label} attachments`;
}

function isTextLikeMimeType(mimeType: string): boolean {
  return (
    mimeType.startsWith('text/') ||
    mimeType === 'application/json' ||
    mimeType === 'application/x-ndjson'
  );
}
