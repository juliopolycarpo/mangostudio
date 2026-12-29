import { describe, expect, it } from 'bun:test';

import { hashLibraryFile, type LibraryInstance } from '@mangostudio/shared/library';

import { readComparableHashes } from '../../../../src/modules/library/application/comparable-content';
import { groupByVersion } from '../../../../src/modules/library/application/divergence';

const hashOf = async (text: string) =>
  (await hashLibraryFile('/rule', { readFile: () => new TextEncoder().encode(text) })).contentHash;

const ruleFor = (text: string) =>
  `---\ndescription: "${text}"\nalwaysApply: true\n---\n\n# ${text}`;

function entry(contentHash: string, format: 'mdc' | 'markdown-plain' = 'mdc') {
  const instance: LibraryInstance = {
    locationId: 'cursor-rules',
    path: '/home/test/.cursor/rules/global.mdc',
    modifiedAtMs: 1,
    format,
    valid: true,
    contentHash,
    sizeBytes: 1,
  };
  return { ref: { kind: 'instruction' as const, slug: 'global' }, instance };
}

/** Named fake for the machine's file read, counting how often it is asked. */
class FakeRuleReader {
  reads = 0;
  constructor(private readonly text: string | Error) {}
  readonly read = () => {
    this.reads += 1;
    return this.text instanceof Error ? Promise.reject(this.text) : Promise.resolve(this.text);
  };
}

describe('readComparableHashes', () => {
  it('gives a generated rule the hash of its text, reading the file once', async () => {
    const rule = ruleFor('Once');
    const reader = new FakeRuleReader(rule);
    const scanned = entry(await hashOf(rule));

    const first = await readComparableHashes([scanned], reader.read);
    const second = await readComparableHashes([scanned], reader.read);

    expect(first.hashes.get(scanned.instance)).toBe(await hashOf('# Once'));
    expect(second.hashes.get(scanned.instance)).toBe(await hashOf('# Once'));
    expect(reader.reads).toBe(1);
  });

  it('gives nothing when the text read is not the file that was hashed', async () => {
    const scanned = entry(await hashOf(ruleFor('Scanned')));

    const comparable = await readComparableHashes(
      [scanned],
      new FakeRuleReader(ruleFor('Changed since')).read
    );

    expect(comparable).toEqual({ hashes: new Map(), failed: [] });
  });

  it('reports a location once, however many of its files cannot be read', async () => {
    const scanned = entry(await hashOf(ruleFor('Unreadable')));
    const other = entry(await hashOf(ruleFor('Also unreadable')));

    const comparable = await readComparableHashes(
      [scanned, other],
      new FakeRuleReader(new Error('link down')).read
    );

    expect(comparable).toEqual({
      hashes: new Map(),
      failed: [{ locationId: 'cursor-rules', reason: 'unreadable' }],
    });
  });

  it('reads only rule files', async () => {
    const reader = new FakeRuleReader(ruleFor('Plain'));

    await readComparableHashes(
      [entry(await hashOf(ruleFor('Plain')), 'markdown-plain')],
      reader.read
    );

    expect(reader.reads).toBe(0);
  });
});

describe('groupByVersion', () => {
  it('names a version by the copy that is the text, whatever the order', () => {
    const rule = { contentHash: 'rule', comparableHash: 'text' };
    const plain = { contentHash: 'text' };

    expect(groupByVersion([rule, plain])).toEqual([
      { version: 'text', contentHash: 'text', members: [plain, rule] },
    ]);
  });

  it('never splits identical files, such as a rule copied into a plain location', () => {
    const rule = { contentHash: 'rule', comparableHash: 'text' };
    const copied = { contentHash: 'rule' };

    expect(groupByVersion([rule, copied, { contentHash: 'text' }]).map((v) => v.version)).toEqual([
      'rule',
      'text',
    ]);
  });
});
