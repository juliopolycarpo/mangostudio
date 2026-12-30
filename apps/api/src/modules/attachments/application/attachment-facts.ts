/**
 * Reads from an attachment's bytes what vendors limit: the pixels of an image,
 * the pages of a PDF. What cannot be read is left out, never guessed.
 */

import { inflateSync } from 'node:zlib';

import type { ProviderRuntimeAttachment } from '../../../services/providers/types';
import { readImageSize } from './image-size';

type AttachmentFacts = Pick<ProviderRuntimeAttachment, 'imageSize' | 'pdf'>;

/** Bounds what one PDF can make the hub decompress. */
const PDF_OBJECT_STREAMS_MAX_BYTES = 32 * 1024 * 1024;

/**
 * @example
 * readAttachmentFacts({ kind: 'pdf', bytes }); // { pdf: { pages: 12, encrypted: false } }
 */
export function readAttachmentFacts({
  kind,
  bytes,
}: Pick<ProviderRuntimeAttachment, 'kind' | 'bytes'>): AttachmentFacts {
  if (kind === 'image') {
    const imageSize = readImageSize(bytes);
    return imageSize ? { imageSize } : {};
  }
  return kind === 'pdf' ? { pdf: readPdfFacts(bytes) } : {};
}

function readPdfFacts(bytes: Uint8Array): NonNullable<AttachmentFacts['pdf']> {
  // One character per byte, so offsets in the text are offsets in the file.
  const source = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('latin1');
  const encrypted = /\/Encrypt\s*(?:\d+\s+\d+\s+R|<<)/.test(source);
  if (encrypted) return { encrypted };

  const pages = readPageTreeCount([source, ...readObjectStreams(source, bytes)]);
  return { encrypted, ...(pages === undefined ? {} : { pages }) };
}

/**
 * The largest `/Count` of a page tree node: the root of the tree counts every page. Both keys
 * stand in the same dictionary, so they are looked for between two brackets, once per stretch:
 * one pattern over the whole file could take minutes on a file made for it.
 */
function readPageTreeCount(sources: readonly string[]): number | undefined {
  let pages: number | undefined;
  for (const source of sources) {
    for (const [stretch] of source.matchAll(/[^<>]+/g)) {
      if (!/\/Type\s*\/Pages\b/.test(stretch)) continue;
      const count = /\/Count\s+(\d+)/.exec(stretch)?.[1];
      if (count !== undefined) pages = Math.max(pages ?? 0, Number(count));
    }
  }
  return pages;
}

/** PDF 1.5 and later can keep the page tree inside compressed object streams. */
function readObjectStreams(source: string, bytes: Uint8Array): string[] {
  const contents: string[] = [];
  let remaining = PDF_OBJECT_STREAMS_MAX_BYTES;
  // Each search goes on where the last stream ended, so no part of the file is read twice.
  let end = 0;
  while (remaining > 0) {
    const type = source.indexOf('/ObjStm', end);
    if (type === -1) break;
    const keyword = source.indexOf('stream', type);
    end = source.indexOf('endstream', keyword);
    if (keyword === -1 || end === -1) break;
    const start = keyword + 'stream'.length + (source.startsWith('\r\n', keyword + 6) ? 2 : 1);
    try {
      const content = inflateSync(bytes.subarray(start, end), { maxOutputLength: remaining });
      remaining -= content.byteLength;
      contents.push(content.toString('latin1'));
    } catch {
      // Another filter, or over the bound: the count stays unknown if it was here.
    }
  }
  return contents;
}
