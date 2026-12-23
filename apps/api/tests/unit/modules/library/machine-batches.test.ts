import { describe, expect, it, spyOn } from 'bun:test';

import {
  type LibraryWriteBookkeeping,
  runMachineBatches,
  settleLibraryWrite,
} from '../../../../src/modules/library/application/machine-batches';

interface FakeAnswer {
  readonly partial: boolean;
  readonly changed: string[];
  readonly failed: { environmentId: string }[];
  readonly backups: { environmentId: string; backupId: string }[];
}

const answer = (overrides: Partial<FakeAnswer> = {}): FakeAnswer => ({
  partial: false,
  changed: [],
  failed: [],
  backups: [],
  ...overrides,
});
const changedOn = (environmentId: string): FakeAnswer =>
  answer({
    changed: [`copy-on-${environmentId}`],
    backups: [{ environmentId, backupId: `set-${environmentId}` }],
  });

/** Machines `a`, `b` and `c`, each answering or throwing what the test scripts. */
class ScriptedMachines {
  readonly written: string[] = [];

  constructor(private readonly script: Readonly<Record<string, FakeAnswer | Error>>) {}

  run() {
    const batches = new Map(Object.keys(this.script).map((id) => [id, [`copy-on-${id}`]]));
    return runMachineBatches<string, FakeAnswer>(batches, {
      write: (environmentId) => {
        this.written.push(environmentId);
        const scripted = this.script[environmentId];
        return scripted instanceof Error ? Promise.reject(scripted) : Promise.resolve(scripted);
      },
      changedRows: (result) => result.changed,
      unconfirmed: (environmentId) => answer({ partial: true, failed: [{ environmentId }] }),
    });
  }
}

describe('runMachineBatches', () => {
  it('writes the machines in order and names no single backup across two sets', async () => {
    const machines = new ScriptedMachines({ b: changedOn('b'), a: changedOn('a') });

    const run = await machines.run();

    expect(machines.written).toEqual(['b', 'a']);
    expect(run.backups.map((handle) => handle.backupId)).toEqual(['set-b', 'set-a']);
    expect(run).toMatchObject({ partial: false, notReached: [] });
    expect('backupId' in run).toBe(false);
  });

  it('names the backup when exactly one machine produced a set', async () => {
    const run = await new ScriptedMachines({ a: answer(), b: changedOn('b') }).run();

    expect(run.backupId).toBe('set-b');
  });

  it('stops at the first failure and reports the machines it did not reach', async () => {
    const failure = answer({ failed: [{ environmentId: 'b' }] });
    const machines = new ScriptedMachines({ a: changedOn('a'), b: failure, c: changedOn('c') });

    const run = await machines.run();

    expect(machines.written).toEqual(['a', 'b']);
    expect(run.notReached).toEqual([['c', ['copy-on-c']]]);
    // `b` undid its own writes, but `a` still holds new files.
    expect(run).toMatchObject({ partial: true, backupId: 'set-a' });
  });

  it('is not partial when the first machine fails cleanly', async () => {
    const failure = answer({ failed: [{ environmentId: 'a' }] });

    expect(await new ScriptedMachines({ a: failure, b: changedOn('b') }).run()).toMatchObject({
      partial: false,
      backups: [],
    });
  });

  it('rethrows while nothing has changed, even after a machine answered', async () => {
    const machines = new ScriptedMachines({ a: answer(), b: new Error('socket closed') });

    await expect(machines.run()).rejects.toThrow('socket closed');
  });

  it.each([
    ['a changed row', answer({ changed: ['copy-on-a'] })],
    ['a backup set', answer({ backups: [{ environmentId: 'a', backupId: 'set-a' }] })],
  ])('turns a throw into an unconfirmed result after %s', async (_label, first) => {
    const run = await new ScriptedMachines({
      a: first,
      b: new Error('socket closed'),
      c: answer(),
    }).run();

    expect(run.results).toEqual([
      first,
      answer({ partial: true, failed: [{ environmentId: 'b' }] }),
    ]);
    expect(run.partial).toBe(true);
    expect(run.backups).toEqual(first.backups);
    expect(run.notReached.map(([environmentId]) => environmentId)).toEqual(['c']);
  });
});

/** Records the bookkeeping calls in the order they were made. */
class RecordingBookkeeping implements LibraryWriteBookkeeping {
  readonly calls: unknown[] = [];

  constructor(private readonly refusedBackupId?: string) {}

  resetCaches(rows: Iterable<{ readonly environmentId: string }>): void {
    this.calls.push(['reset', [...rows].map((row) => row.environmentId)]);
  }

  recordBackup(
    ...[userId, input]: Parameters<LibraryWriteBookkeeping['recordBackup']>
  ): Promise<void> {
    this.calls.push(['record', userId, input.backupId, input.operation, input.pinned]);
    return input.backupId === this.refusedBackupId
      ? Promise.reject(new Error('index is locked'))
      : Promise.resolve();
  }
}

describe('settleLibraryWrite', () => {
  const settle = (write: () => Promise<FakeAnswer>, bookkeeping: LibraryWriteBookkeeping) =>
    settleLibraryWrite(
      {
        userId: 'user-1',
        operation: 'removal',
        pinned: true,
        environmentIds: ['a', 'b'],
        write,
        changedRows: (result) => result.changed.map((environmentId) => ({ environmentId })),
      },
      bookkeeping
    );

  it('resets changed, failed and backed-up machines before it indexes any set', async () => {
    const written = answer({
      partial: true,
      changed: ['a'],
      failed: [{ environmentId: 'b' }],
      backups: [{ environmentId: 'c', backupId: 'set-c' }],
    });
    const bookkeeping = new RecordingBookkeeping();

    expect(await settle(() => Promise.resolve(written), bookkeeping)).toBe(written);
    expect(bookkeeping.calls).toEqual([
      ['reset', ['a', 'b', 'c']],
      ['record', 'user-1', 'set-c', 'removal', true],
    ]);
  });

  it('resets every targeted machine and rethrows when the write throws', async () => {
    const bookkeeping = new RecordingBookkeeping();
    const outcome = await settle(
      () => Promise.reject(new Error('socket closed')),
      bookkeeping
    ).catch((error: unknown) => error);

    expect(outcome).toEqual(new Error('socket closed'));
    expect(bookkeeping.calls).toEqual([['reset', ['a', 'b']]]);
  });

  it('keeps the result and the other sets when one cannot be indexed', async () => {
    const logged = spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const written = answer({ backups: [...changedOn('a').backups, ...changedOn('b').backups] });
      const bookkeeping = new RecordingBookkeeping('set-a');

      expect(await settle(() => Promise.resolve(written), bookkeeping)).toBe(written);
      expect(bookkeeping.calls.slice(1)).toEqual([
        ['record', 'user-1', 'set-a', 'removal', true],
        ['record', 'user-1', 'set-b', 'removal', true],
      ]);
      expect(logged).toHaveBeenCalledTimes(1);
    } finally {
      logged.mockRestore();
    }
  });
});
