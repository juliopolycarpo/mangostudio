import { describe, expect, it } from 'bun:test';

import {
  type AttachmentRoute,
  isAttachmentSupportedByProvider,
  OPENAI_IMAGE_TYPES,
  unsupportedAttachmentNotes,
} from '../../../../src/services/providers/core/attachment-content';
import type {
  ModelCapabilities,
  ProviderRuntimeAttachment,
} from '../../../../src/services/providers/types';

const IMAGES_ONLY: AttachmentRoute = { kinds: ['image'], imageTypes: OPENAI_IMAGE_TYPES };
const TEXT_MODEL: ModelCapabilities = { text: true, image: false, streaming: true };

function attachment(
  kind: ProviderRuntimeAttachment['kind'],
  mimeType: string
): ProviderRuntimeAttachment {
  return {
    id: 'att-1',
    originalName: 'file',
    mimeType,
    sizeBytes: 4,
    kind,
    bytes: new Uint8Array([1, 2, 3, 4]),
  };
}

const PNG = attachment('image', 'image/png');

describe('what of an attachment reaches a model', () => {
  const cases: ReadonlyArray<{
    name: string;
    file: ProviderRuntimeAttachment;
    capabilities: ModelCapabilities | undefined;
    reason: string | null;
  }> = [
    {
      name: 'an image goes to a model with image input',
      file: PNG,
      capabilities: { ...TEXT_MODEL, imageInput: true },
      reason: null,
    },
    {
      name: 'an image goes to a model nothing is known about',
      file: PNG,
      capabilities: undefined,
      reason: null,
    },
    {
      name: 'an image stays out for a model without image input',
      file: PNG,
      capabilities: { ...TEXT_MODEL, imageInput: false },
      reason: 'this model does not support image attachments',
    },
    {
      name: 'the note claims nothing about a model whose image input is not recorded',
      file: PNG,
      capabilities: TEXT_MODEL,
      reason: 'MangoStudio does not know whether this model accepts image attachments',
    },
    {
      name: 'an image type the vendor rejects stays out',
      file: attachment('image', 'image/avif'),
      capabilities: { ...TEXT_MODEL, imageInput: true },
      reason: 'this provider does not accept image/avif images',
    },
    {
      name: 'a PDF stays out of a request format without files, and the model is not blamed',
      file: attachment('pdf', 'application/pdf'),
      capabilities: { ...TEXT_MODEL, pdfInput: true },
      reason: 'MangoStudio does not send PDF attachments to this provider',
    },
  ];

  it.each(cases)('$name', ({ file, capabilities, reason }) => {
    expect(isAttachmentSupportedByProvider(file, capabilities, IMAGES_ONLY)).toBe(reason === null);
    expect(unsupportedAttachmentNotes([file], capabilities, IMAGES_ONLY)).toEqual(
      reason === null
        ? []
        : [`[Attachment "file" (${file.mimeType}, 4 bytes) was not sent because ${reason}.]`]
    );
  });
});
