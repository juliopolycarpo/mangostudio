/**
 * Reads width and height from the header of a PNG, JPEG, GIF or WebP, without decoding it.
 * `Bun.Image` is not an option: the compiled hub is built without the codecs behind it
 * (`scripts/lib/hub-trim.ts`).
 */

export interface ImageSize {
  readonly width: number;
  readonly height: number;
}

/**
 * The size, or undefined for another format or a file that ends too early.
 * // Usage: readImageSize(bytes) // → { width: 640, height: 480 }
 */
export function readImageSize(bytes: Uint8Array): ImageSize | undefined {
  const file = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (start: number, end: number) => file.toString('latin1', start, end);
  try {
    if (tag(1, 4) === 'PNG') {
      return { width: file.readUInt32BE(16), height: file.readUInt32BE(20) };
    }
    if (tag(0, 3) === 'GIF') return { width: file.readUInt16LE(6), height: file.readUInt16LE(8) };
    if (tag(0, 4) === 'RIFF' && tag(8, 12) === 'WEBP') return readWebpSize(file, tag(12, 16));
    if (file.readUInt16BE(0) === 0xffd8) return readJpegSize(file);
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
  }
  return undefined;
}

/** https://developers.google.com/speed/webp/docs/riff_container */
function readWebpSize(file: Buffer, format: string): ImageSize | undefined {
  if (format === 'VP8X') {
    return { width: file.readUIntLE(24, 3) + 1, height: file.readUIntLE(27, 3) + 1 };
  }
  if (format === 'VP8L') {
    const packed = file.readUInt32LE(21);
    return { width: (packed & 0x3fff) + 1, height: ((packed >>> 14) & 0x3fff) + 1 };
  }
  // The two bits above the size are a scale hint.
  if (format === 'VP8 ') {
    return { width: file.readUInt16LE(26) & 0x3fff, height: file.readUInt16LE(28) & 0x3fff };
  }
  return undefined;
}

/** Goes from segment to segment up to the frame header, which holds the size. */
function readJpegSize(file: Buffer): ImageSize | undefined {
  let offset = 2;
  while (file.readUInt8(offset) === 0xff) {
    const marker = file.readUInt8(offset + 1);
    if (marker === 0xff) {
      offset += 1; // A fill byte before the marker.
      continue;
    }
    // SOF0 to SOF15, without the tables (DHT, JPG, DAC) that share the range.
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return { width: file.readUInt16BE(offset + 7), height: file.readUInt16BE(offset + 5) };
    }
    offset += 2 + file.readUInt16BE(offset + 2);
  }
  return undefined;
}
