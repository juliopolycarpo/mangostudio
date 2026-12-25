import { describe, expect, it } from 'bun:test';
import { deflateSync } from 'node:zlib';

import { readAttachmentFacts } from '../../../../src/modules/attachments/application/attachment-facts';

const pdf = (...parts: Array<string | Uint8Array>) =>
  Buffer.concat(
    parts.map((part) => (typeof part === 'string' ? Buffer.from(part, 'latin1') : part))
  );

const PAGE_TREE = '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 142 >>';

function objectStream(content: string, lineEnd = '\n'): Uint8Array {
  return pdf(
    `%PDF-1.7\n5 0 obj\n<< /Type /ObjStm /N 1 /First 4 /Filter /FlateDecode >>${lineEnd}stream${lineEnd}`,
    deflateSync(Buffer.from(content, 'latin1')),
    '\nendstream\nendobj\n%%EOF'
  );
}

describe('readAttachmentFacts', () => {
  it.each([
    {
      name: 'a plain page tree, by its root',
      bytes: pdf(
        `%PDF-1.4\n2 0 obj\n${PAGE_TREE}\nendobj\n3 0 obj\n<< /Type /Pages /Parent 2 0 R /Count 70 >>\nendobj`
      ),
      facts: { pages: 142, encrypted: false },
    },
    {
      name: 'a count written before the type',
      bytes: pdf('%PDF-1.4\n2 0 obj\n<</Count 7/Kids[3 0 R]/Type/Pages>>\nendobj'),
      facts: { pages: 7, encrypted: false },
    },
    {
      name: 'a page tree in a compressed object stream',
      bytes: objectStream(`2 0 ${PAGE_TREE}`),
      facts: { pages: 142, encrypted: false },
    },
    {
      name: 'an object stream after CRLF',
      bytes: objectStream(`2 0 ${PAGE_TREE}`, '\r\n'),
      facts: { pages: 142, encrypted: false },
    },
    {
      name: 'an encrypted file',
      bytes: pdf(`%PDF-1.4\n2 0 obj\n${PAGE_TREE}\nendobj\ntrailer\n<< /Encrypt 9 0 R >>`),
      facts: { encrypted: true },
    },
    {
      name: 'nothing it does not know: the count of an outline is not a page count',
      bytes: pdf('%PDF-1.4\n8 0 obj\n<< /Type /Outlines /Count 30 >>\nendobj'),
      facts: { encrypted: false },
    },
    {
      name: 'nothing from a broken object stream',
      bytes: pdf('<< /Type /ObjStm >>\nstream\nnot deflate\nendstream'),
      facts: { encrypted: false },
    },
  ])('reads from a PDF: $name', ({ bytes, facts }) => {
    expect(readAttachmentFacts({ kind: 'pdf', bytes })).toEqual({ pdf: facts });
  });

  it.each(['/Count 1 ', '/Type /Pages ', '/Type /ObjStm '])(
    'reads a PDF made of "%s" in time that grows with its size only',
    (piece) => {
      const bytes = pdf(piece.repeat(300_000), 'endstream');
      const startedAt = performance.now();

      expect(readAttachmentFacts({ kind: 'pdf', bytes })).toEqual({
        pdf: { encrypted: false },
      });

      const elapsedMs = performance.now() - startedAt;
      expect(elapsedMs, `milliseconds for ${bytes.byteLength} bytes`).toBeLessThan(2_000);
    }
  );

  it('reads the size of an image, and leaves out one it cannot read', () => {
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
      'base64'
    );

    expect(readAttachmentFacts({ kind: 'image', bytes: png })).toEqual({
      imageSize: { width: 1, height: 1 },
    });
    expect(readAttachmentFacts({ kind: 'image', bytes: new Uint8Array([1, 2]) })).toEqual({});
  });

  it('has nothing to say about a text file', () => {
    expect(readAttachmentFacts({ kind: 'text', bytes: Buffer.from('/Encrypt 9 0 R') })).toEqual({});
  });
});
