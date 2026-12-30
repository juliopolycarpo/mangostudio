import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { readImageSize } from '../../../../src/modules/attachments/application/image-size';

const FIXTURES = join(import.meta.dir, '../../../support/fixtures/file-type');
const fixture = (name: string) => readFileSync(join(FIXTURES, name));

/** The first 30 bytes of an extended WebP whose canvas has this size. */
function extendedWebp(width: number, height: number): Buffer {
  const header = Buffer.alloc(30);
  header.write('RIFF', 0, 'latin1');
  header.write('WEBPVP8X', 8, 'latin1');
  header.writeUIntLE(width - 1, 24, 3);
  header.writeUIntLE(height - 1, 27, 3);
  return header;
}

describe('readImageSize', () => {
  it.each(['fixture.png', 'fixture.jpg', 'fixture.gif', 'fixture.webp'])('reads %s', (name) => {
    expect(readImageSize(fixture(name))).toEqual({ width: 200, height: 133 });
  });

  it('reads a lossless WebP and a progressive JPEG as Bun decodes them', async () => {
    const image = () => new Bun.Image(fixture('fixture.png')).resize(121, 37, { fit: 'fill' });
    for (const encoded of [
      await image().webp({ lossless: true }).bytes(),
      await image().jpeg({ progressive: true }).bytes(),
    ]) {
      expect(readImageSize(encoded)).toEqual({ width: 121, height: 37 });
    }
  });

  it('reads the canvas of an extended WebP', () => {
    expect(readImageSize(extendedWebp(16_000, 9_000))).toEqual({ width: 16_000, height: 9_000 });
  });

  it('knows nothing about another format or a file that ends too early', () => {
    for (const name of ['fixture-heic.heic', 'fixture-yuv420-8bit.avif', 'fixture-minimal.pdf']) {
      expect(readImageSize(fixture(name)), name).toBeUndefined();
    }
    for (const name of ['fixture.png', 'fixture.jpg', 'fixture.gif', 'fixture.webp']) {
      for (const length of [0, 1, 4, 7]) {
        expect(
          readImageSize(fixture(name).subarray(0, length)),
          `the first ${length} bytes of ${name}`
        ).toBeUndefined();
      }
    }
  });

  it('ends on a JPEG whose segments lead nowhere', () => {
    expect(readImageSize(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0]))).toBeUndefined();
    expect(readImageSize(Buffer.alloc(100_000, 0xff).fill(0xd8, 1, 2))).toBeUndefined();
  });
});
