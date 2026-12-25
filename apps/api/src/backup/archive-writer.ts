/**
 * Writes a gzip tar as a stream, so the size of an archive never decides how much memory a
 * backup needs. `Bun.Archive` takes every member's bytes at once.
 */

import { constants } from 'node:fs';
import { type FileHandle, lstat, open } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';

const BLOCK_BYTES = 512;
const NAME_FIELD_BYTES = 100;
/** Largest size the 11 octal digits of a ustar header hold. */
const USTAR_MAX_SIZE = 0o777_7777_7777;
/** Regular members are private to whoever unpacks the archive. */
const MEMBER_MODE = 0o600;
const EXECUTABLE_MEMBER_MODE = 0o700;
const TYPE_FILE = '0';
const TYPE_PAX_HEADER = 'x';

export interface ArchiveMember {
  /** Path in the archive, with `/` between folders. */
  readonly name: string;
  /** Exactly how many bytes `content` yields. */
  readonly size: number;
  /** Unpacks as a file its owner may execute. */
  readonly executable?: boolean;
  readonly content: AsyncIterable<Uint8Array>;
}

/** A block of `value` as octal digits, NUL-terminated, filling a header field of `length`. */
function octal(value: number, length: number): string {
  return `${value.toString(8).padStart(length - 1, '0')}\0`;
}

function headerBlock(
  name: Uint8Array,
  size: number,
  type: string,
  modifiedAt: number,
  mode = MEMBER_MODE
): Buffer {
  const header = Buffer.alloc(BLOCK_BYTES);
  header.set(name.subarray(0, NAME_FIELD_BYTES), 0);
  header.write(octal(mode, 8), 100, 'latin1');
  header.write(octal(0, 8), 108, 'latin1'); // uid
  header.write(octal(0, 8), 116, 'latin1'); // gid
  header.write(octal(size, 12), 124, 'latin1');
  header.write(octal(modifiedAt, 12), 136, 'latin1');
  header.write('        ', 148, 'latin1'); // the checksum counts its own field as spaces
  header.write(type, 156, 'latin1');
  header.write('ustar\x0000', 257, 'latin1');
  const checksum = header.reduce((sum, byte) => sum + byte, 0);
  header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 'latin1');
  return header;
}

function padding(size: number): Buffer {
  return Buffer.alloc((BLOCK_BYTES - (size % BLOCK_BYTES)) % BLOCK_BYTES);
}

/** One pax record: `<length> <key>=<value>\n`, where the length counts its own digits. */
function paxRecord(key: string, value: string): string {
  const body = ` ${key}=${value}\n`;
  const bodyBytes = Buffer.byteLength(body);
  let length = bodyBytes + 1;
  while (length !== bodyBytes + String(length).length) {
    length = bodyBytes + String(length).length;
  }
  return `${length}${body}`;
}

/** The blocks that announce a member. A pax header carries what a ustar header cannot hold. */
export function tarMemberHeader(
  name: string,
  size: number,
  modifiedAt: number,
  executable = false
): Buffer {
  const nameBytes = Buffer.from(name);
  const isLongName = nameBytes.length > NAME_FIELD_BYTES;
  // Bytes above 0x7f have no defined encoding in a ustar name.
  const needsPaxName = isLongName || nameBytes.some((byte) => byte > 0x7f);
  const records = [
    ...(needsPaxName ? [paxRecord('path', name)] : []),
    ...(size > USTAR_MAX_SIZE ? [paxRecord('size', String(size))] : []),
  ].join('');
  const header = headerBlock(
    nameBytes,
    size > USTAR_MAX_SIZE ? 0 : size,
    TYPE_FILE,
    modifiedAt,
    executable ? EXECUTABLE_MEMBER_MODE : MEMBER_MODE
  );
  if (records === '') return header;
  const pax = Buffer.from(records);
  return Buffer.concat([
    headerBlock(Buffer.from('pax-header'), pax.length, TYPE_PAX_HEADER, modifiedAt),
    pax,
    padding(pax.length),
    header,
  ]);
}

async function* tarBytes(
  members: AsyncIterable<ArchiveMember>,
  modifiedAt: number
): AsyncGenerator<Uint8Array> {
  for await (const { name, size, executable, content } of members) {
    yield tarMemberHeader(name, size, modifiedAt, executable);
    yield* content;
    yield padding(size);
  }
  // Two empty blocks end a tar.
  yield Buffer.alloc(BLOCK_BYTES * 2);
}

async function writeFully(handle: FileHandle, chunk: Uint8Array): Promise<void> {
  let written = 0;
  while (written < chunk.length) {
    const { bytesWritten } = await handle.write(chunk, written, chunk.length - written);
    if (bytesWritten <= 0) throw new Error('Backup archive write made no progress.');
    written += bytesWritten;
  }
}

/**
 * Writes `members` to a new gzip tar at `path`, readable by its owner only, and flushes it. The
 * members are pulled one at a time as the disk keeps up. Fails when `path` exists, and when
 * the entry at `path` is no longer the file it wrote.
 *
 * @example
 * await writeArchive('/private/staging/archive.tar.gz', members(), new Date());
 */
export async function writeArchive(
  path: string,
  members: AsyncIterable<ArchiveMember>,
  createdAt: Date
): Promise<void> {
  // One descriptor from creation to flush, so nothing can be swapped in between.
  // Windows FlushFileBuffers requires write access on it.
  const handle = await open(
    path,
    constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
    0o600
  );
  try {
    await pipeline(
      tarBytes(members, Math.floor(createdAt.getTime() / 1000)),
      createGzip({ level: 6 }),
      async (compressed: AsyncIterable<Uint8Array>) => {
        for await (const chunk of compressed) await writeFully(handle, chunk);
      }
    );
    await handle.chmod(0o600);
    await handle.sync();
    const [written, entry] = await Promise.all([
      handle.stat({ bigint: true }),
      lstat(path, { bigint: true }),
    ]);
    if (!entry.isFile() || entry.dev !== written.dev || entry.ino !== written.ino) {
      throw new Error(
        `Backup archive ${path} was replaced while it was written. Choose a folder that only your user can write to.`
      );
    }
  } finally {
    await handle.close();
  }
}
