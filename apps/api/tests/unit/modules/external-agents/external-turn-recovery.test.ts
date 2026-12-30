import { beforeEach, describe, expect, it } from 'bun:test';

import type { ExternalAgentEvent } from '@mangostudio/shared/external-agents';
import type {
  ExternalApprovalPart,
  ExternalTurnPart,
  MessagePart,
} from '@mangostudio/shared/types';

import { getDb } from '../../../../src/db/database';
import type { ExternalTurnAttemptState } from '../../../../src/db/types';
import { ExternalTranscriptWriter } from '../../../../src/modules/external-agents/application/external-transcript-writer';
import {
  reconcileExternalTurns,
  sealOrphanedExternalTurnAttempts,
} from '../../../../src/modules/external-agents/application/external-turn-recovery';
import { ExternalTurnTranscript } from '../../../../src/modules/external-agents/domain/external-turn-transcript';
import {
  readContinuation,
  writeContinuation,
} from '../../../../src/modules/external-agents/infrastructure/external-session-continuation-repository';
import {
  insertAttempt,
  listAttemptsForMessage,
  transitionAttempt,
} from '../../../../src/modules/external-agents/infrastructure/external-turn-attempt-repository';
import { reconcileStaleTurns } from '../../../../src/modules/generation/application/turn-recovery';
import {
  insertTestExternalChat,
  insertTestMessage,
  insertTestUser,
} from '../../../support/factories';

let userId = '';
let chatId = '';

const ACTIVE_TURN_PART: ExternalTurnPart = {
  type: 'external_turn',
  version: 1,
  targetId: 'codex',
  sessionId: 'session-1',
  nativeTurnId: 'native-turn-1',
  status: 'active',
  startedAt: 1_000,
  updatedAt: 1_500,
  lastSequence: 4,
  eventCount: 4,
  persistedBytes: 128,
};

const PENDING_APPROVAL_PART: ExternalApprovalPart = {
  type: 'external_approval',
  targetId: 'codex',
  requestId: 'req-1',
  kind: 'command',
  title: 'Run the migration',
  options: [{ id: 'approve', isDestructive: false }],
  expiresAtMs: 9_999,
};

async function insertGeneratingMessage(parts: MessagePart[]): Promise<string> {
  const id = `message-${crypto.randomUUID()}`;
  await insertTestMessage(chatId, {
    id,
    role: 'ai',
    text: 'partial answer',
    isGenerating: true,
    interactionMode: 'agent',
    parts: JSON.stringify(parts),
  });
  return id;
}

async function readParts(id: string): Promise<{ parts: MessagePart[]; generating: boolean }> {
  const row = await getDb()
    .selectFrom('messages')
    .select(['parts', 'isGenerating'])
    .where('id', '=', id)
    .executeTakeFirstOrThrow();
  return {
    parts: row.parts ? (JSON.parse(row.parts) as MessagePart[]) : [],
    generating: row.isGenerating === 1,
  };
}

beforeEach(async () => {
  const user = await insertTestUser();
  userId = user.id;
  chatId = `chat-${crypto.randomUUID()}`;
  await insertTestExternalChat(userId, { id: chatId });
});

/** A turn that checkpointed three activities and died with a fourth running. */
async function crashMidTurn() {
  const transcript = new ExternalTurnTranscript({
    targetId: 'codex',
    sessionId: 'session-1',
    startedAt: 1_000,
  });
  const messageId = await insertGeneratingMessage(transcript.parts);
  const writer = new ExternalTranscriptWriter(getDb(), messageId, transcript, () => 1_000);
  let sequence = 0;
  const apply = async (event: ExternalAgentEvent) => {
    sequence += 1;
    transcript.apply(event, { sequence, at: 1_000 + sequence });
    await writer.write({ force: true });
  };
  for (let index = 0; index < 4; index += 1) {
    await apply({ type: 'text_delta', text: `Step ${index} of the answer. ` });
    await apply({
      type: 'activity_started',
      callId: `call-${index}`,
      activity: { name: 'Bash', kind: 'command', title: `step ${index}`, detail: 'input' },
    });
    if (index === 3) continue;
    await apply({
      type: 'activity_completed',
      callId: `call-${index}`,
      result: { status: 'completed', detail: `result ${index}` },
    });
  }
  writer.close();
  return { messageId, transcript };
}

const storedMessage = (id: string) =>
  getDb()
    .selectFrom('messages')
    .select(['text', 'parts', 'isGenerating'])
    .where('id', '=', id)
    .executeTakeFirstOrThrow();

const storedDeltas = (messageId: string) =>
  getDb()
    .selectFrom('message_checkpoint_deltas')
    .select('seq')
    .where('messageId', '=', messageId)
    .execute();

describe('external turn recovery', () => {
  it.each(['hub-restarted', 'cancelled-by-user'] as const)(
    'stores a turn that crashed mid-way as if it had ended while the hub ran (%s)',
    async (reason) => {
      const { messageId, transcript } = await crashMidTurn();
      // The crash left the row at its first checkpoint; the rest is only in the deltas.
      expect((await storedMessage(messageId)).text).toBe('Step 0 of the answer. ');
      expect(await storedDeltas(messageId)).toHaveLength(10);

      expect(await reconcileExternalTurns({ reason, chatId, now: () => 9_000 }, getDb())).toBe(1);
      // The generic sweep runs next at boot and must find nothing left to settle.
      expect(await reconcileStaleTurns({ chatId, reasonCode: 'server_restart' }, getDb())).toBe(0);

      const stored = await storedMessage(messageId);
      transcript.finalize(reason, 9_000);
      expect(stored.isGenerating).toBe(0);
      expect(stored.text).toBe(transcript.text);
      const parts = JSON.parse(stored.parts ?? '[]') as MessagePart[];
      expect(parts).toEqual(transcript.parts);
      expect(
        parts.flatMap((part) => (part.type === 'external_activity' ? [part.status] : []))
      ).toEqual([
        'completed',
        'completed',
        'completed',
        reason === 'cancelled-by-user' ? 'cancelled' : 'failed',
      ]);
      expect(await storedDeltas(messageId)).toEqual([]);
    }
  );

  it('reconciles the other turns when one row holds a damaged element', async () => {
    const damagedId = await insertGeneratingMessage([null] as unknown as MessagePart[]);
    const healthyId = await insertGeneratingMessage([{ ...ACTIVE_TURN_PART }]);

    expect(await reconcileExternalTurns({ reason: 'hub-restarted', chatId }, getDb())).toBe(1);

    expect((await readParts(healthyId)).generating).toBe(false);
    // Not recognisable as an external turn, so the generic sweep settles it.
    expect((await readParts(damagedId)).generating).toBe(true);
  });

  it('terminates an orphaned external turn and records why', async () => {
    const messageId = await insertGeneratingMessage([
      { ...ACTIVE_TURN_PART },
      { type: 'text', text: 'partial answer' },
    ]);

    await expect(
      reconcileExternalTurns({ reason: 'hub-restarted', chatId }, getDb())
    ).resolves.toBe(1);

    const stored = await readParts(messageId);
    expect(stored.generating).toBe(false);
    expect(stored.parts[0]).toMatchObject({
      type: 'external_turn',
      status: 'terminal',
      terminalReason: 'hub-restarted',
    });
    // The partial transcript survives: it is what the vendor actually said.
    expect(stored.parts[1]).toEqual({ type: 'text', text: 'partial answer', incomplete: true });
  });

  it('leaves no wait and no blank reasoning on a turn that died in them', async () => {
    const messageId = await insertGeneratingMessage([
      { ...ACTIVE_TURN_PART, waiting: 'runtime-unreachable' },
      { type: 'text', text: 'a finished paragraph' },
      { type: 'thinking', text: '' },
    ]);

    await reconcileExternalTurns({ reason: 'hub-restarted', chatId }, getDb());

    const [turnPart, ...content] = (await readParts(messageId)).parts;
    expect(turnPart).not.toHaveProperty('waiting');
    // It stopped in the reasoning, so the paragraph before it is not cut off.
    expect(content).toEqual([{ type: 'text', text: 'a finished paragraph' }]);
  });

  it('records an approval as cancelled when the user stopped the turn', async () => {
    const messageId = await insertGeneratingMessage([
      { ...ACTIVE_TURN_PART },
      { ...PENDING_APPROVAL_PART },
    ]);

    await reconcileExternalTurns({ reason: 'cancelled-by-user', chatId }, getDb());

    expect((await readParts(messageId)).parts[1]).toMatchObject({ decisionSource: 'cancelled' });
  });

  it('seals an approval nobody will ever answer', async () => {
    const messageId = await insertGeneratingMessage([
      { ...ACTIVE_TURN_PART },
      { ...PENDING_APPROVAL_PART },
    ]);

    await reconcileExternalTurns({ reason: 'hub-restarted', chatId }, getDb());

    const approval = (await readParts(messageId)).parts.find(
      (part): part is ExternalApprovalPart => part.type === 'external_approval'
    );
    expect(approval).toMatchObject({ decisionSource: 'expired' });
    expect(approval?.decision).toBeUndefined();
  });

  it('leaves a live turn alone', async () => {
    const messageId = await insertGeneratingMessage([{ ...ACTIVE_TURN_PART }]);

    await expect(
      reconcileExternalTurns(
        { reason: 'hub-restarted', chatId, isActive: (id) => id === messageId },
        getDb()
      )
    ).resolves.toBe(0);
    expect((await readParts(messageId)).generating).toBe(true);
  });

  it('leaves an internal turn to the generic sweep', async () => {
    const messageId = await insertGeneratingMessage([{ type: 'text', text: 'internal' }]);

    await expect(
      reconcileExternalTurns({ reason: 'hub-restarted', chatId }, getDb())
    ).resolves.toBe(0);
    expect((await readParts(messageId)).generating).toBe(true);
  });

  it('clears a row recorded terminal before its final update landed', async () => {
    const messageId = await insertGeneratingMessage([
      { ...ACTIVE_TURN_PART, status: 'terminal', terminalReason: 'cancelled-by-user' },
    ]);

    await expect(
      reconcileExternalTurns({ reason: 'hub-restarted', chatId }, getDb())
    ).resolves.toBe(1);
    const stored = await readParts(messageId);
    // The flag goes; the reason the turn actually ended for stays.
    expect(stored.generating).toBe(false);
    expect(stored.parts[0]).toMatchObject({ terminalReason: 'cancelled-by-user' });
  });

  describe('(f) submission receipts at boot', () => {
    async function withAttempt(state: ExternalTurnAttemptState): Promise<string> {
      const messageId = await insertGeneratingMessage([{ ...ACTIVE_TURN_PART }]);
      const id = `attempt-${crypto.randomUUID()}`;
      await insertAttempt(
        {
          id,
          messageId,
          chatId,
          userId,
          environmentId: 'local',
          sessionId: 'session-1',
          clientMessageId: 'client-1',
          inputFingerprint: 'sha256:0',
          createdAt: 1,
          updatedAt: 1,
        },
        getDb()
      );
      if (state !== 'acceptance-unknown') {
        await transitionAttempt(id, ['acceptance-unknown'], state, { at: 2 }, getDb());
      }
      return messageId;
    }

    async function outcome(messageId: string) {
      const stored = await readParts(messageId);
      const attempts = await listAttemptsForMessage(messageId, getDb());
      return {
        reason: (stored.parts[0] as ExternalTurnPart).terminalReason,
        attempts: attempts.map((row) => row.state),
      };
    }

    it('ends a turn whose submission was never confirmed as acceptance-unknown', async () => {
      const messageId = await withAttempt('acceptance-unknown');
      await reconcileExternalTurns({ reason: 'hub-restarted', chatId }, getDb());
      expect(await outcome(messageId)).toEqual({
        reason: 'acceptance-unknown',
        attempts: ['unresolved'],
      });
    });

    it('ends a turn whose submission was already unresolved as acceptance-unknown', async () => {
      const messageId = await withAttempt('unresolved');
      await reconcileExternalTurns({ reason: 'hub-restarted', chatId }, getDb());
      expect(await outcome(messageId)).toEqual({
        reason: 'acceptance-unknown',
        attempts: ['unresolved'],
      });
    });

    it('keeps hub-restarted for an accepted turn', async () => {
      const messageId = await withAttempt('accepted');
      await reconcileExternalTurns({ reason: 'hub-restarted', chatId }, getDb());
      expect(await outcome(messageId)).toEqual({ reason: 'hub-restarted', attempts: ['terminal'] });
    });

    it('seals a not-submitted turn without replaying it', async () => {
      const messageId = await withAttempt('not-submitted');
      await reconcileExternalTurns({ reason: 'hub-restarted', chatId }, getDb());
      expect(await outcome(messageId)).toEqual({ reason: 'hub-restarted', attempts: ['terminal'] });
    });

    it("lets a user's own cancel keep its reason", async () => {
      const messageId = await withAttempt('acceptance-unknown');
      await reconcileExternalTurns({ reason: 'cancelled-by-user', messageId }, getDb());
      expect(await outcome(messageId)).toEqual({
        reason: 'cancelled-by-user',
        attempts: ['unresolved'],
      });
    });

    it('seals receipts left open under a turn that already finished', async () => {
      const messageId = await withAttempt('accepted');
      await getDb()
        .updateTable('messages')
        .set({
          isGenerating: 0,
          parts: JSON.stringify([
            { ...ACTIVE_TURN_PART, status: 'terminal', terminalReason: 'completed' },
          ]),
        })
        .where('id', '=', messageId)
        .execute();
      const unconfirmed = await withAttempt('acceptance-unknown');
      await getDb()
        .updateTable('messages')
        .set({ isGenerating: 0 })
        .where('id', '=', unconfirmed)
        .execute();

      await sealOrphanedExternalTurnAttempts(getDb());

      const rows = [
        ...(await listAttemptsForMessage(messageId, getDb())),
        ...(await listAttemptsForMessage(unconfirmed, getDb())),
      ];
      expect(rows.map((row) => [row.state, row.terminalReason])).toEqual([
        ['terminal', 'completed'],
        ['unresolved', 'hub-restarted'],
      ]);
    });

    it('leaves the receipts of a still-generating turn to the message sweep', async () => {
      const messageId = await withAttempt('acceptance-unknown');
      await sealOrphanedExternalTurnAttempts(getDb());
      expect((await listAttemptsForMessage(messageId, getDb())).map((row) => row.state)).toEqual([
        'acceptance-unknown',
      ]);
    });

    it('is idempotent', async () => {
      const messageId = await withAttempt('accepted');
      await reconcileExternalTurns({ reason: 'hub-restarted', chatId }, getDb());
      await reconcileExternalTurns({ reason: 'hub-restarted', chatId }, getDb());
      expect(await outcome(messageId)).toEqual({ reason: 'hub-restarted', attempts: ['terminal'] });
    });
  });

  describe('the stored conversation of a turn the hub stopped watching', () => {
    async function storeConversation(
      targetId: 'claude' | 'codex',
      runtimeSessionId = 'session-1'
    ): Promise<void> {
      await writeContinuation(
        {
          chatId,
          userId,
          environmentId: 'local',
          targetId,
          canonicalWorkspacePath: '/work/repo',
          vendorAccountFingerprint: null,
          credentialHomeFingerprint: null,
          runtimeSessionId,
          nativeSessionId: 'native-1',
          effectiveConfiguration: null,
          updatedAt: 1_000,
        },
        getDb()
      );
    }

    it('is marked unresumable for a harness that would carry on the killed turn', async () => {
      await storeConversation('claude');
      await insertGeneratingMessage([{ ...ACTIVE_TURN_PART, targetId: 'claude' }]);

      await reconcileExternalTurns({ reason: 'hub-restarted', chatId }, getDb());

      expect(
        (await readContinuation(chatId, getDb()))?.unresumable,
        'expected a Claude conversation left mid-turn by a hub restart to be unresumable'
      ).toBe(true);
    });

    it('is marked even when a reopen re-pointed the turn at a session no event was written for', async () => {
      // The row names the session the reopen opened; the stored turn still names the first one.
      await storeConversation('claude', 'session-2');
      await insertGeneratingMessage([
        { ...ACTIVE_TURN_PART, targetId: 'claude', sessionId: 'session-1' },
      ]);

      await reconcileExternalTurns({ reason: 'hub-restarted', chatId }, getDb());

      expect(
        (await readContinuation(chatId, getDb()))?.unresumable,
        'expected the conversation of session-2 to be unresumable though the turn names session-1'
      ).toBe(true);
    });

    it('is left alone for a harness that stops a turn by protocol', async () => {
      await storeConversation('codex');
      await insertGeneratingMessage([{ ...ACTIVE_TURN_PART }]);

      await reconcileExternalTurns({ reason: 'hub-restarted', chatId }, getDb());

      expect(
        (await readContinuation(chatId, getDb()))?.unresumable,
        'expected a Codex conversation to stay resumable'
      ).toBe(false);
    });

    it('is not marked by a turn that had already recorded how it ended', async () => {
      await storeConversation('claude');
      await insertGeneratingMessage([
        {
          ...ACTIVE_TURN_PART,
          targetId: 'claude',
          status: 'terminal',
          terminalReason: 'completed',
        },
      ]);

      await reconcileExternalTurns({ reason: 'hub-restarted', chatId }, getDb());

      expect((await readContinuation(chatId, getDb()))?.unresumable).toBe(false);
    });
  });
});
