/**
 * A second identity for copies the hub itself converted. A Cursor rule is the
 * instruction under a generated header, so its file hash never matches the
 * source; the hash of the text under the header does. The answer comes from the
 * one file, without looking for the source.
 */

import type { LibraryInstance } from '@mangostudio/shared/library';
import { hashLibraryFile } from '@mangostudio/shared/library';
import type { ReadLibraryInstance } from '@mangostudio/shared/library/machine';
import { setBounded } from '@mangostudio/shared/utils/bounded-map';

import { textUnderGeneratedMdcHeader } from './adapters/markdown-mdc';

export type ComparableHashes = ReadonlyMap<LibraryInstance, string>;

/** By file hash, which fixes the answer, so a file is read once and not once per scan. */
const knownByContentHash = new Map<string, string | null>();
const MAX_KNOWN_HASHES = 256;

export async function readComparableHashes(
  entries: readonly ReadLibraryInstance[],
  readText: (instance: LibraryInstance) => Promise<string | undefined>
): Promise<ComparableHashes> {
  const comparable = new Map<LibraryInstance, string>();
  await Promise.all(
    entries.map(async ({ instance }) => {
      if (instance.format !== 'mdc' || !instance.valid) return;
      let known = knownByContentHash.get(instance.contentHash);
      if (known === undefined) {
        const rule = await readText(instance).catch(() => undefined);
        // A text that does not hash back to the file (cut off, a dropped BOM,
        // bytes that are not UTF-8, a newer version) proves nothing about it.
        if (rule === undefined || (await hashText(instance.path, rule)) !== instance.contentHash) {
          return;
        }
        const text = textUnderGeneratedMdcHeader(rule);
        known = text === undefined ? null : await hashText(instance.path, text);
        setBounded(knownByContentHash, instance.contentHash, known, MAX_KNOWN_HASHES);
      }
      if (known !== null) comparable.set(instance, known);
    })
  );
  return comparable;
}

async function hashText(path: string, text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  return (await hashLibraryFile(path, { readFile: () => bytes })).contentHash;
}
