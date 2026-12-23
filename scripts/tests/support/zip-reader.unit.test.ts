import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { archiveMembers, writeArchive } from '../../lib/archive-creation';
import { handBuiltZip } from './hand-built-zip';
import { readZipMembers } from './zip-reader';

const encoder = new TextEncoder();
const text = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

describe('readZipMembers on a hand-built ZIP', () => {
  const compressible = 'mango '.repeat(500);

  test('reads stored and deflated members with names and bytes intact', () => {
    const members = readZipMembers(
      handBuiltZip([
        { name: "it's a name.txt", content: 'stored bytes', method: 0 },
        { name: 'nested/deflated.txt', content: compressible, method: 8 },
      ])
    );
    expect(members.map((member) => member.name)).toEqual([
      "it's a name.txt",
      'nested/deflated.txt',
    ]);
    const contentByName = new Map(members.map((member) => [member.name, text(member.bytes)]));
    expect(contentByName.get("it's a name.txt")).toBe('stored bytes');
    expect(contentByName.get('nested/deflated.txt')).toBe(compressible);
  });

  test('reads an archive with no members', () => {
    expect(readZipMembers(handBuiltZip([]))).toEqual([]);
  });

  test('rejects a member whose bytes do not match the recorded CRC-32', () => {
    expect(() =>
      readZipMembers(handBuiltZip([{ name: 'bad.txt', content: 'payload', method: 0, crc: 1 }]))
    ).toThrow(/\(zip member bad\.txt\): expected crc32 1 \| received \d+/);
  });

  test('rejects a compression method it cannot decode instead of returning raw bytes', () => {
    expect(() =>
      readZipMembers(handBuiltZip([{ name: 'bz.txt', content: 'payload', method: 12 }]))
    ).toThrow(
      '(zip member bz.txt): expected compression method 0 (stored) or 8 (deflate) | received 12'
    );
  });

  test('rejects bytes that are not a ZIP', () => {
    expect(() => readZipMembers(encoder.encode('not a zip, just text'))).toThrow(
      '(zip): expected an end-of-central-directory record | received none in 20 bytes'
    );
  });
});

describe('readZipMembers on a ZIP from writeArchive', () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  test('matches the staged files, including a deflated one', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mango-zip-reader-'));
    roots.push(root);
    const staged = join(root, 'staged');
    mkdirSync(staged);
    const compressible = 'mango '.repeat(500);
    writeFileSync(join(staged, 'compressible.txt'), compressible);
    writeFileSync(join(staged, 'tiny.txt'), 'x');
    const archivePath = join(root, 'created.zip');
    await writeArchive(archivePath, archiveMembers(staged, ''), { format: 'zip' });

    const members = readZipMembers(new Uint8Array(readFileSync(archivePath)));
    expect(members.map((member) => member.name).sort()).toEqual(['compressible.txt', 'tiny.txt']);
    const byName = new Map(members.map((member) => [member.name, text(member.bytes)]));
    expect(byName.get('compressible.txt')).toBe(compressible);
    expect(byName.get('tiny.txt')).toBe('x');
  });
});
