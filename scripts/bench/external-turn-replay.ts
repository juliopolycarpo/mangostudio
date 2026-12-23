#!/usr/bin/env bun

/**
 * Replays one external-agent turn through a checkout's own transcript and transcript writer
 * against a real SQLite file, and prints one JSON line with what its checkpoints cost.
 *
 * `checkpoint-writes.ts` runs this in a fresh child for each `external-*` scenario: a hub turn of
 * that kind needs a vendor CLI, and the writer is the part being measured. Events carry virtual
 * timestamps, and the writer's timers run on the same virtual clock, so the one-second cadence
 * fires as it would live while the replay runs flat out.
 * Everything a checkpoint does is synchronous work (bun:sqlite blocks), so the time from the write
 * call to its settling is time the hub's event loop could serve nobody else.
 */

import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { ExternalAgentEvent } from '@mangostudio/shared/external-agents';

import {
  type ExternalReplayMeasure,
  type ExternalReplayShape,
  parseProcIo,
} from './checkpoint-writes';

export interface TimedEvent {
  readonly event: ExternalAgentEvent;
  /** Virtual milliseconds since the previous event. */
  readonly afterMs: number;
}

const DELTA_CHARS = 40;
const DELTA_MS = 50;
const TOOL_MS = 2_000;
/** Longer than the one-second cadence, so a checkpoint lands while the empty phase is open. */
const WITHHELD_REASONING_MS = 3_000;

/** Distinct per activity, so nothing about the replay depends on repeated content. */
function numberedText(label: string, length: number): string {
  let text = '';
  for (let line = 0; text.length < length; line += 1) text += `${label} line ${line}: "value"\n`;
  return text.slice(0, length);
}

function* deltas(type: 'text_delta' | 'reasoning_delta', text: string): Generator<TimedEvent> {
  for (let offset = 0; offset < text.length; offset += DELTA_CHARS) {
    yield { event: { type, text: text.slice(offset, offset + DELTA_CHARS) }, afterMs: DELTA_MS };
  }
}

/** The ordered vendor events of one turn, without its ending. */
export function* externalTurnEvents(shape: ExternalReplayShape): Generator<TimedEvent> {
  for (let index = 0; index < shape.activities; index += 1) {
    const callId = `call-${index}`;
    yield { event: { type: 'reasoning_started' }, afterMs: DELTA_MS };
    yield* deltas('reasoning_delta', numberedText(`thought ${index}`, shape.reasoningChars));
    yield {
      event: { type: 'reasoning_ended' },
      afterMs: shape.reasoningChars > 0 ? DELTA_MS : WITHHELD_REASONING_MS,
    };
    yield* deltas('text_delta', numberedText(`prose ${index}`, shape.proseChars));
    yield {
      event: {
        type: 'activity_started',
        callId,
        activity: {
          name: 'Bash',
          kind: 'command',
          title: `Run step ${index}`,
          detail: numberedText(`input ${index}`, shape.inputChars),
        },
      },
      afterMs: DELTA_MS,
    };
    yield {
      event: {
        type: 'activity_completed',
        callId,
        result: {
          status: 'completed',
          detail: numberedText(`result ${index}`, shape.resultChars),
        },
      },
      afterMs: TOOL_MS,
    };
  }
}

const writtenBytes = () => parseProcIo(readFileSync('/proc/self/io', 'utf8'));

async function replay(hubDir: string, shape: ExternalReplayShape): Promise<ExternalReplayMeasure> {
  // Loaded from the checkout under measurement, so one command compares two revisions.
  const load = (path: string) => import(join(hubDir, 'apps/api/src', path));
  const { getDb, closeDb } = await load('db/database.ts');
  const { runMigrations } = await load('server/migrations.ts');
  const { insertMessage, listByChatId } = await load(
    'modules/messages/infrastructure/message-repository.ts'
  );
  const { ExternalTurnTranscript } = await load(
    'modules/external-agents/domain/external-turn-transcript.ts'
  );
  const { ExternalTranscriptWriter } = await load(
    'modules/external-agents/application/external-transcript-writer.ts'
  );

  await runMigrations();
  const db = getDb();
  const [userId, chatId, messageId] = [randomUUID(), randomUUID(), randomUUID()];
  const at = new Date().toISOString();
  await db
    .insertInto('user')
    .values({
      id: userId,
      name: 'Bench',
      email: 'bench@example.test',
      emailVerified: 0,
      image: null,
      createdAt: at,
      updatedAt: at,
    })
    .execute();
  await db
    .insertInto('chats')
    .values({
      id: chatId,
      title: 'bench',
      createdAt: 1,
      updatedAt: 1,
      userId,
      runnerKind: 'external',
      runnerTargetId: 'codex',
      searchText: 'bench',
    })
    .execute();

  let clock = 1_000;
  const transcript = new ExternalTurnTranscript({
    targetId: 'codex',
    sessionId: 'bench-session',
    startedAt: clock,
  });
  await insertMessage(
    {
      id: messageId,
      chatId,
      role: 'ai',
      text: '',
      timestamp: clock,
      isGenerating: true,
      interactionMode: 'agent',
      parts: JSON.stringify(transcript.parts),
    },
    db
  );
  let heldTail: { readonly run: () => void; readonly dueAt: number } | undefined;
  const writer = new ExternalTranscriptWriter(
    db,
    messageId,
    transcript,
    () => clock,
    // Best-effort writes start in this turn of the loop, so timing them excludes a timer's idle wait.
    queueMicrotask,
    (run: () => void, delayMs: number) => {
      const armed = { run, dueAt: clock + delayMs };
      heldTail = armed;
      return () => {
        if (heldTail === armed) heldTail = undefined;
      };
    }
  );

  const events = [...externalTurnEvents(shape)];
  let sequence = 0;
  let blockedMs = 0;
  let maxBlockMs = 0;
  /** Runs `request` and every write it starts; those are microtasks, so one macrotask later all are done. */
  const timeWrites = async (request: () => void) => {
    const requestedAt = performance.now();
    request();
    await new Promise((resolve) => setImmediate(resolve));
    const blocked = performance.now() - requestedAt;
    blockedMs += blocked;
    maxBlockMs = Math.max(maxBlockMs, blocked);
  };
  const cpuBefore = process.cpuUsage();
  const ioBefore = writtenBytes();
  const startedAt = performance.now();
  for (const { event, afterMs } of events) {
    const at = clock + afterMs;
    if (heldTail && heldTail.dueAt <= at) {
      const { run, dueAt } = heldTail;
      heldTail = undefined;
      clock = dueAt;
      await timeWrites(run);
    }
    clock = at;
    sequence += 1;
    const application = transcript.apply(event, { sequence, at: clock });
    if (application.terminal) {
      throw new Error(
        `(replay): expected a turn within its budgets | received ${application.terminal} at event ${sequence}`
      );
    }
    await timeWrites(() => void writer.write({ force: application.durable }));
  }
  // The turn's last state, so the stored transcript can be compared with the live one.
  await writer.write({ force: true });
  const wallMs = performance.now() - startedAt;
  const io = writtenBytes();
  const cpu = process.cpuUsage(cpuBefore);

  const { messages } = await listByChatId(chatId, {}, db);
  const transcriptJson = JSON.stringify(transcript.parts);
  if (
    messages[0]?.text !== transcript.text ||
    JSON.stringify(messages[0]?.parts) !== transcriptJson
  ) {
    throw new Error(
      '(replay): expected a reload to read the whole running transcript | received a different one'
    );
  }
  writer.close();
  await closeDb();
  return {
    wallMs,
    cpuMs: (cpu.user + cpu.system) / 1_000,
    wcharBytes: io.wcharBytes - ioBefore.wcharBytes,
    writeBytes: io.writeBytes - ioBefore.writeBytes,
    peakRssKb: process.resourceUsage().maxRSS,
    blockedMs,
    maxBlockMs,
    events: events.length,
    payloadBytes: transcript.turnPart.persistedBytes,
    transcriptBytes: Buffer.byteLength(transcriptJson),
  };
}

if (import.meta.main) {
  const [hubDir, shape] = process.argv.slice(2);
  if (!hubDir || !shape) {
    throw new Error(
      'usage: external-turn-replay.ts <hub-dir> <shape-json> (run by checkpoint-writes.ts)'
    );
  }
  console.log(JSON.stringify(await replay(hubDir, JSON.parse(shape) as ExternalReplayShape)));
}
