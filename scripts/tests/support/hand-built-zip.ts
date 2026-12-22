// A ZIP laid out byte by byte, independent of any writer under test, so a test can
// store names (`../a`, `a\\b`) that `Bun.Archive` would rewrite.

import { deflateRawSync } from 'node:zlib';

export interface HandBuiltMember {
  readonly name: string;
  readonly content: string;
  readonly method: 0 | 8 | 12;
  /** Overrides the stored CRC-32 to build a corrupt member. */
  readonly crc?: number;
}

const encoder = new TextEncoder();

/**
 * Lay out a ZIP byte by byte from the APPNOTE record layouts, independent of any writer under
 * test. Local headers carry an extra field and the end record an archive comment, because real
 * writers add both and the reader must not assume zero lengths.
 */
export function handBuiltZip(
  members: readonly HandBuiltMember[],
  archiveComment = 'built by hand'
): Uint8Array {
  const parts: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  const push = (bytes: Uint8Array): void => {
    parts.push(bytes);
    offset += bytes.length;
  };
  for (const member of members) {
    const name = encoder.encode(member.name);
    const raw = encoder.encode(member.content);
    // Method 12 (bzip2) is never decoded; its payload only has to exist.
    const payload = member.method === 8 ? new Uint8Array(deflateRawSync(raw)) : raw;
    const crc = member.crc ?? Bun.hash.crc32(raw);
    const localExtra = new Uint8Array([0xfe, 0xca, 0x02, 0x00, 0xaa, 0xbb]);

    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true);
    local.setUint16(8, member.method, true);
    local.setUint32(14, crc, true);
    local.setUint32(18, payload.length, true);
    local.setUint32(22, raw.length, true);
    local.setUint16(26, name.length, true);
    local.setUint16(28, localExtra.length, true);

    const entry = new DataView(new ArrayBuffer(46));
    entry.setUint32(0, 0x02014b50, true);
    entry.setUint16(4, 20, true);
    entry.setUint16(6, 20, true);
    entry.setUint16(10, member.method, true);
    entry.setUint32(16, crc, true);
    entry.setUint32(20, payload.length, true);
    entry.setUint32(24, raw.length, true);
    entry.setUint16(28, name.length, true);
    entry.setUint32(42, offset, true);
    central.push(new Uint8Array(entry.buffer), name);

    push(new Uint8Array(local.buffer));
    push(name);
    push(localExtra);
    push(payload);
  }
  const directoryOffset = offset;
  for (const bytes of central) push(bytes);
  const comment = encoder.encode(archiveComment);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, members.length, true);
  end.setUint16(10, members.length, true);
  end.setUint32(12, offset - directoryOffset, true);
  end.setUint32(16, directoryOffset, true);
  end.setUint16(20, comment.length, true);
  push(new Uint8Array(end.buffer));
  push(comment);

  const archive = new Uint8Array(offset);
  let cursor = 0;
  for (const bytes of parts) {
    archive.set(bytes, cursor);
    cursor += bytes.length;
  }
  return archive;
}
