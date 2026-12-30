import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test';

import type { ExternalAgentEvent } from '@mangostudio/shared/external-agents';
import type { MessagePart } from '@mangostudio/shared/types';
import { type Kysely, sql } from 'kysely';

import { getDb } from '../../../../src/db/database';
import type { Database } from '../../../../src/db/types';
import { ExternalTranscriptWriter } from '../../../../src/modules/external-agents/application/external-transcript-writer';
import { ExternalTurnTranscript } from '../../../../src/modules/external-agents/domain/external-turn-transcript';
import { CHECKPOINT_TEXT_INTERVAL_CHARS } from '../../../../src/modules/generation/application/turn-checkpoint';
import {
  type CheckpointDelta,
  type CheckpointedContent,
  foldCheckpointDeltas,
  foldCheckpointDeltasIntoRows,
} from '../../../../src/modules/messages/infrastructure/message-checkpoint-deltas';
import {
  insertMessage,
  listByChatId,
  loadRichHistory,
} from '../../../../src/modules/messages/infrastructure/message-repository';
import { insertTestChat, insertTestUser } from '../../../support/factories';
import { ManualHeldTailClock } from '../../../support/held-tail-clock';

const CHUNK = CHECKPOINT_TEXT_INTERVAL_CHARS;

interface RecordedWrite {
  readonly kind: 'rewrite' | 'delta';
  readonly text: string;
  readonly partCount: number;
  readonly steerStatus: string | undefined;
}

interface PendingWrite {
  readonly write: RecordedWrite;
  release(): void;
  fail(error: Error): void;
}

const EMPTY_CONTENT: CheckpointedContent = {
  text: '',
  parts: [],
  providerState: null,
  generationTime: null,
};

/**
 * Named fake for the stored transcript: the `messages` row and its checkpoint deltas. A write
 * that starts is recorded with the transcript a reader would see once it lands, and only a write
 * that succeeds changes what is stored. While `hold()` is on it stays in flight until released
 * or failed.
 */
class HeldTranscriptDb {
  readonly writes: RecordedWrite[] = [];
  readonly inFlight: PendingWrite[] = [];
  private stored = EMPTY_CONTENT;
  private holding = false;
  private failNext: Error | null = null;

  hold(): void {
    this.holding = true;
  }

  failNextWrite(error: Error): void {
    this.failNext = error;
  }

  releaseOldest(): void {
    this.inFlight.shift()?.release();
  }

  failOldest(error: Error): void {
    this.inFlight.shift()?.fail(error);
  }

  releaseAll(): void {
    this.holding = false;
    while (this.inFlight.length > 0) this.releaseOldest();
  }

  asKysely(): Kysely<Database> {
    return this as unknown as Kysely<Database>;
  }

  transaction() {
    return { execute: <T>(run: (trx: HeldTranscriptDb) => Promise<T>) => run(this) };
  }

  updateTable(table: string) {
    if (table !== 'messages') throw new Error(`expected table: messages | received: ${table}`);
    return new HeldRowRewrite(this);
  }

  insertInto(table: string) {
    if (table !== 'message_checkpoint_deltas') {
      throw new Error(`expected table: message_checkpoint_deltas | received: ${table}`);
    }
    return new HeldDeltaInsert(this);
  }

  /** The rewrite this belongs to already replaced the stored content. */
  deleteFrom(table: string) {
    if (table !== 'message_checkpoint_deltas') {
      throw new Error(`expected table: message_checkpoint_deltas | received: ${table}`);
    }
    return { where: () => ({ execute: () => Promise.resolve([]) }) };
  }

  rewrite(values: { text: string; parts: string }): Promise<void> {
    const parts = JSON.parse(values.parts) as MessagePart[];
    return this.start({ ...EMPTY_CONTENT, text: values.text, parts }, 'rewrite');
  }

  append(deltaJson: string): Promise<void> {
    const delta = JSON.parse(deltaJson) as CheckpointDelta;
    return this.start(foldCheckpointDeltas(this.stored, [delta]), 'delta');
  }

  private async start(content: CheckpointedContent, kind: RecordedWrite['kind']): Promise<void> {
    const steer = content.parts.find((part) => part.type === 'external_steer');
    const write: RecordedWrite = {
      kind,
      text: content.text,
      partCount: content.parts.length,
      steerStatus: steer?.type === 'external_steer' ? steer.status : undefined,
    };
    this.writes.push(write);
    const failure = this.failNext;
    this.failNext = null;
    if (failure) throw failure;
    if (this.holding) {
      await new Promise<void>((resolve, reject) => {
        this.inFlight.push({ write, release: resolve, fail: reject });
      });
    }
    this.stored = content;
  }
}

/** The `UPDATE messages` of a full rewrite. */
class HeldRowRewrite {
  private values = { text: '', parts: '[]' };

  constructor(private readonly db: HeldTranscriptDb) {}

  set(values: { text: string; parts: string }): this {
    this.values = values;
    return this;
  }

  where(): this {
    return this;
  }

  async executeTakeFirst() {
    await this.db.rewrite(this.values);
    return { numUpdatedRows: 1n };
  }
}

/** The `INSERT ... SELECT` of one delta; the selected literals are the row it stores. */
class HeldDeltaInsert {
  private row: Record<string, unknown> = {};

  constructor(private readonly db: HeldTranscriptDb) {}

  columns(): this {
    return this;
  }

  expression(build: (eb: unknown) => unknown): this {
    const query = {
      select: (literals: Array<[string, unknown]>) => {
        this.row = Object.fromEntries(literals);
        return query;
      },
      where: () => query,
    };
    build({
      selectFrom: () => query,
      val: (value: unknown) => ({ as: (column: string) => [column, value] }),
    });
    return this;
  }

  async executeTakeFirst() {
    await this.db.append(this.row.delta as string);
    return { numInsertedOrUpdatedRows: 1n };
  }
}

/** Collects best-effort wake-ups so a test decides when the macrotask "fires". */
class ManualDefer {
  private readonly queue: Array<() => void> = [];

  readonly defer = (run: () => void): void => {
    this.queue.push(run);
  };

  get armed(): number {
    return this.queue.length;
  }

  fire(): void {
    for (const run of this.queue.splice(0)) run();
  }
}

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function newTranscript() {
  const transcript = new ExternalTurnTranscript({
    targetId: 'codex',
    sessionId: 'session-1',
    startedAt: 1_000,
  });
  let sequence = 0;
  const append = (chars: number) => {
    sequence += 1;
    transcript.apply(
      { type: 'text_delta', text: 'x'.repeat(chars) },
      { sequence, at: 1_000 + sequence }
    );
  };
  return { transcript, append };
}

function setup() {
  const db = new HeldTranscriptDb();
  const manual = new ManualDefer();
  const { transcript, append } = newTranscript();
  const clock = new ManualHeldTailClock(1_000);
  const writer = new ExternalTranscriptWriter(
    db.asKysely(),
    'message-1',
    transcript,
    clock.readNow,
    manual.defer,
    clock.schedule
  );
  const steer = (id = 'steer-1') => {
    transcript.recordSteerAttempt({ clientMessageId: id, text: 'redirect' }, 2_000);
    return id;
  };
  return { db, manual, transcript, state: clock, clock, writer, append, steer };
}

describe('ExternalTranscriptWriter', () => {
  beforeEach(() => {
    spyOn(console, 'error').mockImplementation(() => undefined);
    spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    mock.restore();
  });

  it('writes one snapshot with the latest state for many accepted best-effort calls', async () => {
    const { db, manual, writer, append } = setup();
    db.hold();

    append(CHUNK);
    void writer.write();
    manual.fire();
    await tick();
    expect(db.writes).toHaveLength(1);

    for (let call = 0; call < 256; call++) {
      append(CHUNK);
      void writer.write();
    }
    manual.fire();
    await tick();
    // The held write blocks the trailing one: nothing has been serialized for it yet.
    expect(db.writes).toHaveLength(1);

    const flushed = writer.flush();
    db.releaseAll();
    await flushed;

    expect(db.writes).toHaveLength(2);
    expect(db.writes[1]?.text.length).toBe(CHUNK * 257);
  });

  it('accepts a burst inside one macrotask as a single wake-up', async () => {
    const { db, manual, writer, append } = setup();
    for (let call = 0; call < 50; call++) {
      append(CHUNK);
      void writer.write();
    }
    expect(manual.armed).toBe(1);

    manual.fire();
    await writer.flush();

    expect(db.writes).toHaveLength(1);
    expect(db.writes[0]?.text.length).toBe(CHUNK * 50);
  });

  it('writes forced calls queued behind best-effort ones in order, never replaced', async () => {
    const { db, manual, writer, append } = setup();
    db.hold();

    append(CHUNK);
    void writer.write();
    manual.fire();
    await tick();
    append(CHUNK);
    void writer.write();
    manual.fire();

    append(10);
    const forced = writer.write({ force: true });
    append(10);
    const secondForced = writer.write({ force: true });
    db.releaseAll();
    await forced;
    await secondForced;
    await writer.flush();

    // The held first write, then each forced call as its own write: the dirty
    // best-effort snapshot they superseded produced none of its own.
    expect(db.writes.map((write) => write.text.length)).toEqual([
      CHUNK,
      CHUNK * 2 + 20,
      CHUNK * 2 + 20,
    ]);
  });

  it('never lets a stale snapshot land after newer state', async () => {
    const { db, manual, writer, append } = setup();
    db.hold();

    append(CHUNK);
    void writer.write();
    manual.fire();
    await tick();
    append(CHUNK);
    void writer.write();
    manual.fire();
    append(5);
    const forced = writer.write({ force: true });
    append(CHUNK);
    void writer.write();
    manual.fire();
    db.releaseAll();
    await forced;
    await writer.flush();

    const lengths = db.writes.map((write) => write.text.length);
    expect(lengths).toEqual([...lengths].sort((a, b) => a - b));
    expect(lengths[lengths.length - 1]).toBe(CHUNK * 3 + 5);
  });

  it('keeps a flush barrier open until the required write that superseded its snapshot lands', async () => {
    const { db, manual, writer, append, steer } = setup();
    db.hold();

    append(CHUNK);
    void writer.write();
    manual.fire();
    await tick();
    // The first write is held. Accept newer state, flush it behind the held
    // write, then let a required write supersede that queued snapshot.
    append(CHUNK);
    void writer.write();
    let flushed = false;
    const flush = writer.flush().then(() => {
      flushed = true;
    });
    steer();
    const required = writer.writeRequired();

    db.releaseOldest();
    await tick();

    // The required write has started and is held: flush must still be waiting for it.
    expect({ flushed, writesStarted: db.writes.length, inFlight: db.inFlight.length }).toEqual({
      flushed: false,
      writesStarted: 2,
      inFlight: 1,
    });

    db.releaseAll();
    await flush;
    await required;
    expect(db.writes[db.writes.length - 1]).toMatchObject({
      text: 'x'.repeat(CHUNK * 2),
      steerStatus: 'accepted',
    });
  });

  it('keeps a flush barrier open for the snapshot a failed required write handed back', async () => {
    const { db, transcript, writer, append, steer } = setup();
    db.hold();
    append(CHUNK);
    void writer.write();
    const id = steer();
    const required = writer.writeRequired(() =>
      transcript.resolveSteerRejected(id, 'turn-not-steerable')
    );
    const requiredOutcome = required.then(
      () => 'resolved',
      (error: unknown) => String(error)
    );
    let rejectionPersistedWhenFlushResolved = false;
    const flush = writer.flush().then(() => {
      rejectionPersistedWhenFlushResolved = db.writes.some(
        (write) => write.steerStatus === 'rejected'
      );
    });
    await tick();
    db.failOldest(new Error('disk full'));
    await tick();
    db.releaseAll();
    await flush;
    expect(await requiredOutcome).toContain('disk full');
    expect({ rejectionPersistedWhenFlushResolved }).toEqual({
      rejectionPersistedWhenFlushResolved: true,
    });
  });

  it('keeps a flush barrier open for a best-effort delta accepted while it waits', async () => {
    const { db, manual, writer, append } = setup();
    db.hold();
    append(CHUNK);
    void writer.write();
    manual.fire();
    await tick();
    let lastWrittenLengthWhenFlushResolved = -1;
    const flush = writer.flush().then(() => {
      lastWrittenLengthWhenFlushResolved = db.writes[db.writes.length - 1]?.text.length ?? 0;
    });

    // Accepted after flush captured the held write: it only marks the state dirty.
    append(CHUNK);
    void writer.write();
    db.releaseOldest();
    await tick();
    db.releaseAll();
    await flush;

    expect({ lastWrittenLengthWhenFlushResolved }).toEqual({
      lastWrittenLengthWhenFlushResolved: CHUNK * 2,
    });
  });

  it('flush starts the trailing write without waiting for the deferred wake-up', async () => {
    const { db, writer, append } = setup();
    append(CHUNK);
    void writer.write();
    expect(db.writes).toHaveLength(0);

    await writer.flush();

    expect(db.writes).toHaveLength(1);
    expect(db.writes[0]?.text.length).toBe(CHUNK);
  });

  it('makes a wake-up that fires after a required write superseded its snapshot a no-op', async () => {
    const { db, manual, writer, append, steer } = setup();
    append(CHUNK);
    void writer.write();
    steer();
    await writer.writeRequired();

    manual.fire();
    await writer.flush();

    expect(db.writes).toHaveLength(1);
  });

  it('skips calls below the throttle without scheduling a write', async () => {
    const { db, manual, writer, append } = setup();
    append(CHUNK - 1);
    void writer.write();
    expect(manual.armed).toBe(0);
    manual.fire();
    await writer.flush();
    expect(db.writes).toHaveLength(0);
  });

  it('accepts a call once the time interval has elapsed', async () => {
    const { db, manual, state, writer, append } = setup();
    append(1);
    state.now += 1_000;
    void writer.write();
    manual.fire();
    await writer.flush();
    expect(db.writes.map((write) => write.text.length)).toEqual([1]);
  });

  it('keeps a failed best-effort write from blocking the next one', async () => {
    const { db, manual, writer, append } = setup();
    db.failNextWrite(new Error('disk full'));
    append(CHUNK);
    void writer.write();
    manual.fire();
    await writer.flush();

    append(CHUNK);
    void writer.write();
    manual.fire();
    await writer.flush();

    expect(db.writes.map((write) => write.text.length)).toEqual([CHUNK, CHUNK * 2]);
  });

  it('logs a failed forced write, resolves, and keeps later writes landing', async () => {
    const { db, writer, append } = setup();
    db.failNextWrite(new Error('disk full'));
    append(10);
    await expect(writer.write({ force: true })).resolves.toBeUndefined();

    append(10);
    await writer.write({ force: true });
    expect(db.writes.map((write) => write.text.length)).toEqual([10, 20]);
  });

  it('rejects a failed required write with the original error and keeps later writes landing', async () => {
    const { db, writer, append, steer } = setup();
    db.failNextWrite(new Error('disk full'));
    steer();

    await expect(writer.writeRequired()).rejects.toThrow('disk full');

    append(10);
    await writer.write({ force: true });
    expect(db.writes).toHaveLength(2);
  });

  it('runs the failure correction before any write queued behind the failed required write', async () => {
    const { db, manual, transcript, writer, append, steer } = setup();
    db.hold();
    const id = steer();
    const required = writer.writeRequired(() =>
      transcript.resolveSteerRejected(id, 'not-supported')
    );
    const outcome = required.then(
      () => 'resolved',
      (error: Error) => error.message
    );
    await tick();
    expect(db.inFlight).toHaveLength(1);

    // Accepted while the required write is in flight: its snapshot is taken
    // only once that write has failed and been corrected.
    append(CHUNK);
    void writer.write();
    manual.fire();
    const flushed = writer.flush();
    db.failOldest(new Error('disk full'));
    expect(await outcome).toBe('disk full');
    db.releaseAll();
    await flushed;

    expect(db.writes).toHaveLength(2);
    expect(db.writes[0]?.steerStatus).toBe('accepted');
    expect(db.writes[1]).toMatchObject({ text: 'x'.repeat(CHUNK), steerStatus: 'rejected' });
  });

  it('persists the deltas a failed required write absorbed, with its correction applied', async () => {
    const { db, manual, transcript, writer, append, steer } = setup();
    append(CHUNK);
    void writer.write();
    const id = steer();
    db.failNextWrite(new Error('disk full'));

    await expect(
      writer.writeRequired(() => transcript.resolveSteerRejected(id, 'turn-not-steerable'))
    ).rejects.toThrow('disk full');
    manual.fire();
    await writer.flush();

    // The required write took the dirty snapshot and failed. Nothing else
    // would have persisted the text, so a trailing write must.
    expect(db.writes).toHaveLength(2);
    expect(db.writes[1]).toMatchObject({ text: 'x'.repeat(CHUNK), steerStatus: 'rejected' });
  });
});

describe('ExternalTranscriptWriter held tail', () => {
  beforeEach(() => {
    spyOn(console, 'error').mockImplementation(() => undefined);
    spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    mock.restore();
  });

  /** One accepted write at t = 1000 ms, then a delta the throttle skips at t = 1300 ms. */
  async function stallAfterAcceptedWrite() {
    const harness = setup();
    harness.append(CHUNK);
    void harness.writer.write();
    harness.manual.fire();
    await harness.writer.flush();
    harness.clock.advance(300);
    harness.append(100);
    void harness.writer.write();
    return harness;
  }

  it('writes the held tail one second after the last accepted write when no delta follows', async () => {
    const { db, manual, clock, writer } = await stallAfterAcceptedWrite();
    expect({ writes: db.writes.length, timers: clock.pending }).toEqual({ writes: 1, timers: 1 });

    // 999 ms after the accepted write: the window has not run out.
    clock.advance(699);
    manual.fire();
    await tick();
    expect(db.writes).toHaveLength(1);

    clock.advance(1);
    manual.fire();
    await writer.flush();
    expect(db.writes.map((write) => write.text.length)).toEqual([CHUNK, CHUNK + 100]);
  });

  it('writes the held tail without a flush: the timer alone queues it', async () => {
    const { db, manual, clock } = await stallAfterAcceptedWrite();

    clock.advance(700);
    manual.fire();
    await tick();

    expect(db.writes.map((write) => write.text.length)).toEqual([CHUNK, CHUNK + 100]);
    expect(clock.pending).toBe(0);
  });

  it('lets an accepted delta supersede the timer without a second write', async () => {
    const { db, manual, clock, writer, append } = await stallAfterAcceptedWrite();

    clock.advance(200);
    append(CHUNK);
    void writer.write();
    expect(clock.pending).toBe(0);
    manual.fire();
    await tick();
    clock.advance(5_000);
    manual.fire();
    await tick();

    expect(db.writes.map((write) => write.text.length)).toEqual([CHUNK, CHUNK * 2 + 100]);
  });

  it('cancels the timer when a forced write takes the tail', async () => {
    const { db, clock, writer } = await stallAfterAcceptedWrite();

    await writer.write({ force: true });
    expect(clock.pending).toBe(0);
    clock.advance(5_000);

    expect(db.writes.map((write) => write.text.length)).toEqual([CHUNK, CHUNK + 100]);
  });

  it('cancels the timer on flush', async () => {
    const { db, manual, clock, writer } = await stallAfterAcceptedWrite();

    await writer.flush();
    expect(clock.pending).toBe(0);
    clock.advance(5_000);
    manual.fire();
    await writer.flush();

    expect(db.writes).toHaveLength(1);
  });

  it('leaves no pending timer and writes nothing after close', async () => {
    const { db, manual, clock, writer, append } = await stallAfterAcceptedWrite();

    writer.close();
    expect(clock.pending).toBe(0);
    append(10);
    void writer.write();
    expect(clock.pending).toBe(0);
    clock.advance(5_000);
    manual.fire();
    await writer.flush();

    expect(db.writes).toHaveLength(1);
  });

  it('keeps the write count of a steady stream unchanged', async () => {
    const { db, manual, clock, writer, append } = setup();

    // 250 deltas of 8 characters, 10 ms apart: an accepted write at deltas 64, 128
    // and 192. Each skipped delta arms the timer; no stall is long enough to fire it.
    for (let delta = 0; delta < 250; delta++) {
      clock.advance(10);
      append(8);
      void writer.write();
      manual.fire();
      await tick();
    }

    expect(db.writes).toHaveLength(3);
  });
});

interface DurableRow {
  readonly text: string;
  readonly isGenerating: number;
  readonly parts: MessagePart[];
}

/** One generating external assistant turn in the real in-memory database, read with its deltas. */
async function setupDurable(options: { defer?: (run: () => void) => void } = {}) {
  const user = await insertTestUser();
  const chat = await insertTestChat(user.id);
  const messageId = crypto.randomUUID();
  const { transcript, append } = newTranscript();
  await insertMessage(
    {
      id: messageId,
      chatId: chat.id,
      role: 'ai',
      text: '',
      timestamp: Date.now(),
      isGenerating: true,
      interactionMode: 'agent',
      parts: JSON.stringify(transcript.parts),
    },
    getDb()
  );
  const writer = new ExternalTranscriptWriter(
    getDb(),
    messageId,
    transcript,
    Date.now,
    ...(options.defer ? [options.defer] : [])
  );
  const readRow = async (): Promise<DurableRow> => {
    const stored = await getDb()
      .selectFrom('messages')
      .select(['id', 'text', 'parts', 'providerState', 'isGenerating'])
      .where('id', '=', messageId)
      .executeTakeFirstOrThrow();
    const [row] = await foldCheckpointDeltasIntoRows([stored], getDb());
    if (!row) throw new Error(`expected message ${messageId} | received: no row`);
    return {
      text: row.text,
      isGenerating: row.isGenerating,
      parts: JSON.parse(row.parts ?? '[]') as MessagePart[],
    };
  };
  const finalize = () =>
    getDb().updateTable('messages').set({ isGenerating: 0 }).where('id', '=', messageId).execute();
  return { chatId: chat.id, messageId, transcript, writer, append, readRow, finalize };
}

/** What a turn may do to its transcript, in an order `seed` fixes: grow, open and drop blocks, settle calls. */
function randomTurnEvents(seed: number, count: number): ExternalAgentEvent[] {
  let state = seed;
  const below = (limit: number) => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    return Math.floor((state / 2_147_483_648) * limit);
  };
  const callId = () => `call-${below(12)}`;
  const events: Array<(index: number) => ExternalAgentEvent> = [
    (index) => ({ type: 'text_delta', text: `prose ${index} \u{1F96D}` }),
    (index) => ({ type: 'reasoning_delta', text: `thought ${index} ` }),
    () => ({ type: 'reasoning_started' }),
    () => ({ type: 'reasoning_ended' }),
    (index) => ({ type: 'notice', severity: 'warning', title: `retry ${index}` }),
    (index) => ({
      type: 'activity_started',
      callId: `call-${index % 12}`,
      activity: { name: 'Bash', kind: 'command', title: `step ${index}`, detail: 'input' },
    }),
    (index) => ({
      type: 'activity_updated',
      callId: callId(),
      update: { detail: `progress ${index}` },
    }),
    (index) => ({
      type: 'activity_completed',
      callId: callId(),
      result: { status: below(2) ? 'completed' : 'failed', detail: `result ${index}` },
    }),
    () => ({ type: 'usage', usage: { inputTokens: below(1_000) } }),
  ];
  return Array.from({ length: count }, (_, index) => {
    const event = events[below(events.length)];
    if (!event) throw new Error(`expected an event kind for step ${index} | received: undefined`);
    return event(index);
  });
}

/**
 * The same turn without explicit reasoning phases. Closing an empty phase removes its part, which
 * the planner answers with a rewrite; without one, every write after the first is a delta.
 */
const growingTurnEvents = (seed: number, count: number): ExternalAgentEvent[] =>
  randomTurnEvents(seed, count * 2)
    .filter((event) => event.type !== 'reasoning_started')
    .slice(0, count);

const countDeltas = async (messageId: string): Promise<number> =>
  (
    await getDb()
      .selectFrom('message_checkpoint_deltas')
      .select('seq')
      .where('messageId', '=', messageId)
      .execute()
  ).length;

describe('ExternalTranscriptWriter checkpoint deltas', () => {
  it('rewrites the row once and then writes only what changed', async () => {
    const { db, writer, append } = setup();
    for (let index = 0; index < 3; index += 1) {
      append(CHUNK);
      await writer.write({ force: true });
    }

    expect(db.writes.map(({ kind, text }) => [kind, text.length])).toEqual([
      ['rewrite', CHUNK],
      ['delta', CHUNK * 2],
      ['delta', CHUNK * 3],
    ]);
  });

  it('rewrites the row after a failed write, then returns to deltas', async () => {
    const { db, writer, append } = setup();
    append(CHUNK);
    await writer.write({ force: true });
    append(CHUNK);
    db.failNextWrite(new Error('disk full'));
    await writer.write({ force: true });
    append(CHUNK);
    await writer.write({ force: true });
    append(CHUNK);
    await writer.write({ force: true });

    expect(db.writes.map(({ kind, text }) => [kind, text.length])).toEqual([
      ['rewrite', CHUNK],
      ['delta', CHUNK * 2],
      ['rewrite', CHUNK * 3],
      ['delta', CHUNK * 4],
    ]);
  });

  it('shows a reload and the next turn the whole transcript while the turn runs', async () => {
    const { chatId, messageId, transcript, writer } = await setupDurable();
    for (const [index, event] of growingTurnEvents(7, 60).entries()) {
      transcript.apply(event, { sequence: index + 1, at: 2_000 + index });
      await writer.write({ force: true });
    }
    expect(await countDeltas(messageId)).toBe(59);

    const page = await listByChatId(chatId, {}, getDb());
    const [history] = await loadRichHistory(chatId, {}, getDb());

    expect(page.messages[0]).toMatchObject({ text: transcript.text, isGenerating: true });
    expect(page.messages[0]?.parts).toEqual(transcript.parts);
    expect(history?.text).toBe(transcript.text);
    expect(history?.parts).toEqual(transcript.parts);
  });

  it('stores the same transcript as the live turn after every kind of change', async () => {
    for (const seed of [1, 2, 3, 4, 5]) {
      const { transcript, writer, readRow } = await setupDurable();
      for (const [index, event] of randomTurnEvents(seed, 80).entries()) {
        transcript.apply(event, { sequence: index + 1, at: 2_000 + index });
        await writer.write({ force: true });
        const row = await readRow();
        const where = `seed ${seed}, event ${index} (${event.type})`;
        expect({ where, text: row.text, parts: row.parts }).toEqual({
          where,
          text: transcript.text,
          parts: transcript.parts,
        });
      }
    }
  });

  it('loses nothing when a delta fails to store in the middle of a turn', async () => {
    const { messageId, transcript, writer, readRow } = await setupDurable();
    const events = growingTurnEvents(11, 40);
    const applyUpTo = async (from: number, to: number) => {
      for (let index = from; index < to; index += 1) {
        const event = events[index];
        if (!event) throw new Error(`expected event ${index} | received: undefined`);
        transcript.apply(event, { sequence: index + 1, at: 2_000 + index });
        await writer.write({ force: true });
      }
    };
    await applyUpTo(0, 20);
    const beforeFailure = await readRow();

    await sql`CREATE TEMP TRIGGER refuse_delta BEFORE INSERT ON main.message_checkpoint_deltas
      BEGIN SELECT RAISE(ABORT, 'delta refused'); END`.execute(getDb());
    try {
      await applyUpTo(20, 21);
      // The failed write changed nothing that is stored.
      expect(await readRow()).toEqual(beforeFailure);
    } finally {
      await sql`DROP TRIGGER refuse_delta`.execute(getDb());
    }
    await applyUpTo(21, 22);
    expect(await countDeltas(messageId)).toBe(0);
    await applyUpTo(22, 40);

    expect(await countDeltas(messageId)).toBe(18);
    const row = await readRow();
    expect(row.text).toBe(transcript.text);
    expect(row.parts).toEqual(transcript.parts);
  });
});

describe('ExternalTranscriptWriter on SQLite', () => {
  it('lands the trailing write after a tick with the default wake-up', async () => {
    const { writer, append, readRow } = await setupDurable();
    append(CHUNK);
    void writer.write();
    // Accepted, not yet written: the default wake-up is a later macrotask.
    expect((await readRow()).text).toBe('');

    await tick();
    await writer.flush();

    const row = await readRow();
    expect(row.text).toHaveLength(CHUNK);
    expect(row.parts.some((part) => part.type === 'text')).toBe(true);
  });

  it('makes the trailing write a no-op once the turn is no longer generating', async () => {
    const { writer, append, readRow, finalize } = await setupDurable();
    append(CHUNK);
    void writer.write();
    // The turn is finalized before the wake-up fires; the `isGenerating = 1`
    // guard must keep the late snapshot from overwriting the final row.
    await finalize();

    await tick();
    await writer.flush();

    const row = await readRow();
    expect(row.isGenerating).toBe(0);
    expect(row.text).toBe('');
  });

  it('drains accepted text on flush when the turn ends before the wake-up fires', async () => {
    const manual = new ManualDefer();
    const { writer, append, readRow } = await setupDurable({ defer: manual.defer });
    for (let call = 0; call < 3; call++) {
      append(CHUNK);
      void writer.write();
    }
    expect((await readRow()).text).toBe('');

    await writer.flush();

    expect((await readRow()).text).toHaveLength(CHUNK * 3);
  });

  it('leaves the last forced state as the durable row when the turn crashes', async () => {
    const manual = new ManualDefer();
    const { writer, append, readRow } = await setupDurable({ defer: manual.defer });
    append(CHUNK);
    void writer.write();
    append(10);
    await writer.write({ force: true });
    const forced = await readRow();

    // Accepted after the last landed write, then the process dies: neither the
    // wake-up nor flush ever runs.
    append(CHUNK);
    void writer.write();

    expect(forced.text).toHaveLength(CHUNK + 10);
    expect(await readRow()).toEqual(forced);
  });
});
