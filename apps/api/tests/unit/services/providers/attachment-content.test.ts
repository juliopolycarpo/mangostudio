import { describe, expect, it } from 'bun:test';

import {
  type AttachmentRoute,
  OPENAI_IMAGE_TYPES,
  selectAttachments,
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
    const { sent, notes } = selectAttachments([file], capabilities, IMAGES_ONLY);

    expect(sent.map(({ attachment }) => attachment)).toEqual(reason === null ? [file] : []);
    expect(notes).toEqual(
      reason === null
        ? []
        : [`[Attachment "file" (${file.mimeType}, 4 bytes) was not sent because ${reason}.]`]
    );
  });

  it('a route that needs a known model keeps the file from an unknown one', () => {
    const { sent, notes } = selectAttachments([PNG], undefined, {
      ...IMAGES_ONLY,
      knownModelsOnly: true,
    });

    expect(sent).toEqual([]);
    expect(notes).toEqual([
      '[Attachment "file" (image/png, 4 bytes) was not sent because MangoStudio does not know whether this model accepts image attachments.]',
    ]);
  });
});

describe('the limits of one request', () => {
  const LIMITED: AttachmentRoute = {
    kinds: ['image', 'pdf', 'text'],
    imageTypes: ['image/png'],
    limits: {
      imageBase64Bytes: 400_000,
      imageSidePixels: (imageCount) => (imageCount >= 3 ? 1000 : 2000),
      pdfPages: 100,
      textBytes: 200_000,
      totalBase64Bytes: 800_000,
    },
  };
  const sized = (
    kind: 'image' | 'pdf' | 'text',
    originalName: string,
    byteLength: number,
    facts: Partial<ProviderRuntimeAttachment> = {}
  ): ProviderRuntimeAttachment => ({
    ...attachment(kind, { image: 'image/png', pdf: 'application/pdf', text: 'text/plain' }[kind]),
    originalName,
    sizeBytes: byteLength,
    bytes: new Uint8Array(byteLength),
    ...facts,
  });
  const image = (name: string, side: number) =>
    sized('image', name, 30, { imageSize: { width: side, height: 10 } });

  const cases: ReadonlyArray<{
    name: string;
    files: ProviderRuntimeAttachment[];
    sent: string[];
    reasons: string[];
  }> = [
    {
      name: 'an image is measured as base64',
      files: [sized('image', 'at', 300_000), sized('image', 'over', 300_001)],
      sent: ['at'],
      reasons: ['this provider accepts images of at most 0.3 MB'],
    },
    {
      name: 'an image too wide stays out',
      files: [image('at', 2000), image('over', 2001)],
      sent: ['at'],
      reasons: [
        'it measures 2001x10 pixels and this provider accepts at most 2000 per side in this message',
      ],
    },
    {
      name: 'many images lower the side limit',
      files: [image('a', 1000), image('b', 1000), image('over', 1500)],
      sent: ['a', 'b'],
      reasons: [
        'it measures 1500x10 pixels and this provider accepts at most 1000 per side in this message',
      ],
    },
    {
      name: 'the pages of all PDFs count together, and a smaller one still fits',
      files: [
        sized('pdf', 'a', 30, { pdf: { pages: 80, encrypted: false } }),
        sized('pdf', 'over', 30, { pdf: { pages: 21, encrypted: false } }),
        sized('pdf', 'b', 30, { pdf: { pages: 20, encrypted: false } }),
      ],
      sent: ['a', 'b'],
      reasons: ['this model accepts at most 100 PDF pages in one message'],
    },
    {
      name: 'a PDF whose pages could not be counted goes to the vendor, an encrypted one does not',
      files: [
        sized('pdf', 'uncounted', 30, { pdf: { encrypted: false } }),
        sized('pdf', 'locked', 30, { pdf: { encrypted: true } }),
      ],
      sent: ['uncounted'],
      reasons: ['this provider does not accept encrypted PDF files'],
    },
    {
      name: 'text files count together against the context window',
      files: [sized('text', 'a', 150_000), sized('text', 'over', 50_001)],
      sent: ['a'],
      reasons: ["the text files of this message do not fit in this model's context window"],
    },
    {
      name: 'all files together stay inside the request',
      files: [sized('image', 'a', 300_000), sized('pdf', 'b', 300_000), sized('text', 'over', 3)],
      sent: ['a', 'b'],
      reasons: ['this provider accepts at most 0.6 MB of files in one message'],
    },
  ];

  it.each(cases)('$name', ({ files, sent, reasons }) => {
    const selected = selectAttachments(files, undefined, LIMITED);

    expect(selected.sent.map(({ attachment: { originalName } }) => originalName)).toEqual(sent);
    expect(
      selected.notes.map((note) => note.slice(note.indexOf('because ') + 'because '.length, -2))
    ).toEqual(reasons);
  });

  it('counts only the limited kinds as documents, and pages per PDF', () => {
    const { sent, notes } = selectAttachments(
      [
        sized('image', 'image', 300),
        sized('text', 'text', 300),
        sized('pdf', 'a', 30, { pdf: { pages: 10, encrypted: false } }),
        sized('pdf', 'b', 30, { pdf: { pages: 10, encrypted: false } }),
        sized('pdf', 'long', 30, { pdf: { pages: 11, encrypted: false } }),
        sized('pdf', 'big', 33),
      ],
      undefined,
      { ...LIMITED, limits: { pagesPerPdf: 10, documents: { kinds: ['pdf'], base64Bytes: 120 } } }
    );

    expect(sent.map(({ attachment: { originalName } }) => originalName)).toEqual([
      'image',
      'text',
      'a',
      'b',
    ]);
    expect(notes).toHaveLength(2);
    expect(notes[0]).toContain('it has 11 pages and this provider accepts at most 10 in a PDF');
    expect(notes[1]).toContain('of PDF files in one message');
  });
});
