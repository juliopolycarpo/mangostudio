import { expect, it } from 'bun:test';

import { tarMemberHeader } from '../../../src/backup/archive-writer';

const BLOCK_BYTES = 512;

function field(header: Uint8Array, start: number, length: number): string {
  return Buffer.from(header.subarray(start, start + length))
    .toString('utf8')
    .replace(/\0.*$/su, '');
}

it('describes a short ASCII name in one ustar block with a valid checksum', () => {
  const header = tarMemberHeader('uploads/cat.png', 1234, 1_700_000_000);

  expect(header).toHaveLength(BLOCK_BYTES);
  expect(field(header, 0, 100)).toBe('uploads/cat.png');
  expect(field(header, 100, 8)).toBe('0000600');
  expect(parseInt(field(header, 124, 12), 8)).toBe(1234);
  expect(parseInt(field(header, 136, 12), 8)).toBe(1_700_000_000);
  expect(field(header, 156, 1)).toBe('0');
  const spaced = Buffer.from(header).fill(' ', 148, 156);
  expect(parseInt(field(header, 148, 8), 8)).toBe(spaced.reduce((sum, byte) => sum + byte, 0));
});

it.each([
  { label: 'a name of 101 bytes', name: 'x'.repeat(101), size: 1, records: ['path'] },
  { label: 'a non-ASCII name', name: 'uploads/é.png', size: 1, records: ['path'] },
  { label: 'a file of 8 GiB', name: 'big.bin', size: 8 * 1024 ** 3, records: ['size'] },
])('puts $label in a pax header whose records count their own length', (member) => {
  const header = tarMemberHeader(member.name, member.size, 0);

  expect(header).toHaveLength(BLOCK_BYTES * 3);
  expect(field(header, 156, 1)).toBe('x');
  const paxBytes = parseInt(field(header, 124, 12), 8);
  const pax = Buffer.from(header.subarray(BLOCK_BYTES, BLOCK_BYTES + paxBytes));
  const values = { path: member.name, size: String(member.size) };
  let offset = 0;
  for (const key of member.records) {
    const length = parseInt(pax.subarray(offset).toString('utf8'), 10);
    const record = pax.subarray(offset, offset + length).toString('utf8');
    expect(record).toBe(`${length} ${key}=${values[key as keyof typeof values]}\n`);
    offset += length;
  }
  expect(offset).toBe(paxBytes);
});

it('gives an executable member the execute bit of its owner only', () => {
  const header = tarMemberHeader('skills/gh/run.sh', 1, 0, true);

  expect(field(header, 100, 8)).toBe('0000700');
});
