/**
 * The server-owned half of an external chat: which vendor session it resumes.
 *
 * A chat's runner is user-set and lives on `chats`; the native session handle,
 * the runtime session, the canonical workspace and the vendor account are not,
 * and live here. No client request reaches this table — every writer is a
 * server-side decision about a session it just opened.
 *
 * A native session is only valid for one
 * `(user, environment, target, canonical workspace, vendor account)` tuple,
 * which is why each of those is a column: resuming across any change would hand
 * one binding's conversation to another's.
 */

import type { ExternalAgentConfiguration } from '@mangostudio/shared/external-agents';
import { ExternalAgentConfigurationSchema } from '@mangostudio/shared/external-agents';
import type { Kysely } from 'kysely';
import Value from 'typebox/value';

import type { Database } from '../../../db/types';

/**
 * Stands in for a vendor account fingerprint when the agent could not say who is signed in.
 *
 * Not `null`, which is an answer: a signed-in account with no identity to compare, such as an API
 * key. A failed account check says nothing about the account, so it is no evidence of a change.
 * A real fingerprint is 32 hexadecimal digits and never reads as this.
 */
export const UNVERIFIED_VENDOR_ACCOUNT = 'unverified';

/**
 * The account as the page knows it, which has no name for one the agent could not verify.
 *
 * // Usage: identifiedVendorAccount(session.vendorAccountFingerprint) === key.vendorAccountFingerprint
 */
export function identifiedVendorAccount(fingerprint: string | null | undefined): string | null {
  return fingerprint === UNVERIFIED_VENDOR_ACCOUNT ? null : (fingerprint ?? null);
}

/** The tuple a stored continuation is only valid for. */
export interface ExternalContinuationBinding {
  readonly userId: string;
  readonly environmentId: string;
  readonly targetId: string;
  readonly canonicalWorkspacePath: string;
  /**
   * Null when the adapter reported no account identity to compare, and
   * {@link UNVERIFIED_VENDOR_ACCOUNT} when it could not tell who is signed in.
   */
  readonly vendorAccountFingerprint: string | null;
  /**
   * The attested credential home this session was opened against.
   *
   * Null when the environment attested nothing — which, since plan 008, means
   * the turn would not have been authorized in the first place, so a null here
   * is a row from before the column existed rather than a live unproven one.
   */
  readonly credentialHomeFingerprint: string | null;
}

export interface ExternalSessionContinuation extends ExternalContinuationBinding {
  readonly chatId: string;
  readonly runtimeSessionId: string;
  readonly nativeSessionId: string;
  readonly effectiveConfiguration: ExternalAgentConfiguration | null;
  readonly updatedAt: number;
  /**
   * True while the vendor still has to confirm it resumed the adopted session.
   *
   * Only adoption sets it. It is what makes the first open strict — the user
   * named a conversation, and a fallback to a fresh one would answer with the
   * wrong conversation rather than with a failure — and it is cleared as soon
   * as a resume succeeds, after which ordinary turn semantics apply.
   */
  readonly pendingAdoption: boolean;
  /**
   * True while the stored conversation must not be resumed.
   *
   * Set from the end of a turn that may have killed the vendor's child, on a harness that
   * continues a killed turn on resume (Claude). The next open starts a new conversation and says
   * so, and the row that open writes is not marked.
   */
  readonly unresumable: boolean;
}

export async function readContinuation(
  chatId: string,
  db: Kysely<Database>
): Promise<ExternalSessionContinuation | undefined> {
  const row = await db
    .selectFrom('external_session_continuations')
    .selectAll()
    .where('chatId', '=', chatId)
    .executeTakeFirst();
  if (!row) return undefined;

  return {
    chatId: row.chatId,
    userId: row.userId,
    environmentId: row.environmentId,
    targetId: row.targetId,
    canonicalWorkspacePath: row.canonicalWorkspacePath,
    vendorAccountFingerprint: row.vendorAccountFingerprint,
    credentialHomeFingerprint: row.credentialHomeFingerprint,
    runtimeSessionId: row.runtimeSessionId,
    nativeSessionId: row.nativeSessionId,
    effectiveConfiguration: parseEffectiveConfiguration(row.effectiveConfiguration),
    updatedAt: row.updatedAt,
    pendingAdoption: row.pendingAdoption === 1,
    unresumable: row.unresumable === 1,
  };
}

export interface WriteContinuationInput extends ExternalContinuationBinding {
  readonly chatId: string;
  readonly runtimeSessionId: string;
  readonly nativeSessionId: string;
  readonly effectiveConfiguration: ExternalAgentConfiguration | null;
  readonly updatedAt: number;
  readonly pendingAdoption?: boolean;
}

/**
 * Upserts on the `chatId` primary key. The single-flight in the session manager
 * keeps two sends from racing here in the first place; this is what makes a
 * second vendor session impossible rather than unlikely, because a chat has at
 * most one row and the last writer's session is the one anything resumes.
 */
export async function writeContinuation(
  input: WriteContinuationInput,
  db: Kysely<Database>
): Promise<void> {
  const values = {
    chatId: input.chatId,
    userId: input.userId,
    environmentId: input.environmentId,
    targetId: input.targetId,
    canonicalWorkspacePath: input.canonicalWorkspacePath,
    vendorAccountFingerprint: input.vendorAccountFingerprint,
    credentialHomeFingerprint: input.credentialHomeFingerprint,
    runtimeSessionId: input.runtimeSessionId,
    nativeSessionId: input.nativeSessionId,
    effectiveConfiguration: input.effectiveConfiguration
      ? JSON.stringify(input.effectiveConfiguration)
      : null,
    updatedAt: input.updatedAt,
    pendingAdoption: input.pendingAdoption === true ? 1 : 0,
    // A row is written by an open, which has just started or resumed a conversation: not marked.
    unresumable: 0,
  };

  await db
    .insertInto('external_session_continuations')
    .values(values)
    .onConflict((conflict) => conflict.column('chatId').doUpdateSet(values))
    .execute();
}

/**
 * Marks (or unmarks) the stored conversation as unsafe to resume.
 *
 * Conditional on `runtimeSessionId`, the session that ran the turn: a stale end of an older turn
 * must not taint a conversation that a later open has since replaced. Pass `undefined` to mark
 * whichever conversation the chat has now, for a caller that knows the turn is the chat's latest
 * but not which session it ended on (the boot sweep). Returns whether a row was changed.
 *
 * @example
 * await setContinuationUnresumable(chatId, 'session-1', true, db);
 */
export async function setContinuationUnresumable(
  chatId: string,
  runtimeSessionId: string | undefined,
  unresumable: boolean,
  db: Kysely<Database>
): Promise<boolean> {
  let update = db
    .updateTable('external_session_continuations')
    .set({ unresumable: unresumable ? 1 : 0 })
    .where('chatId', '=', chatId)
    .where('unresumable', '=', unresumable ? 0 : 1);
  if (runtimeSessionId !== undefined) {
    update = update.where('runtimeSessionId', '=', runtimeSessionId);
  }
  const result = await update.executeTakeFirst();
  return Number(result.numUpdatedRows) > 0;
}

/**
 * Names the account of a conversation that began while the account check failed.
 *
 * @example
 * await setContinuationAccount(chatId, 'session-1', 'account-a', db);
 */
export async function setContinuationAccount(
  chatId: string,
  runtimeSessionId: string,
  vendorAccountFingerprint: string | null,
  db: Kysely<Database>
): Promise<void> {
  await db
    .updateTable('external_session_continuations')
    .set({ vendorAccountFingerprint })
    .where('chatId', '=', chatId)
    .where('runtimeSessionId', '=', runtimeSessionId)
    .where('vendorAccountFingerprint', '=', UNVERIFIED_VENDOR_ACCOUNT)
    .execute();
}

export async function deleteContinuation(chatId: string, db: Kysely<Database>): Promise<void> {
  await db.deleteFrom('external_session_continuations').where('chatId', '=', chatId).execute();
}

/**
 * Whether a stored continuation may still be resumed.
 *
 * Permission level and approval routing are deliberately *not* part of the
 * tuple: Codex accepts them per turn and Cursor's session mode applies to a
 * live session, so restarting on a permission change would be a regression
 * rather than a safeguard.
 *
 * The vendor account is part of it, but only two known accounts can differ. An account check that
 * failed on either side leaves the conversation valid: dropping it would lose the chat's context
 * over one bad answer.
 *
 * The credential home fingerprint *is* part of it. A resumed vendor session that
 * silently moved to a different OS identity is exactly the failure the
 * attestation exists to detect, and a row written under one identity must not be
 * handed to another — including the null-to-attested transition, which is how a
 * pre-008 row looks and is not something to resume blind.
 */
export function continuationMatches(
  continuation: ExternalContinuationBinding,
  binding: ExternalContinuationBinding
): boolean {
  return (
    continuation.userId === binding.userId &&
    continuation.environmentId === binding.environmentId &&
    continuation.targetId === binding.targetId &&
    continuation.canonicalWorkspacePath === binding.canonicalWorkspacePath &&
    vendorAccountsMayBeSame(
      continuation.vendorAccountFingerprint,
      binding.vendorAccountFingerprint
    ) &&
    continuation.credentialHomeFingerprint === binding.credentialHomeFingerprint
  );
}

function vendorAccountsMayBeSame(left: string | null, right: string | null): boolean {
  return (
    left === right || left === UNVERIFIED_VENDOR_ACCOUNT || right === UNVERIFIED_VENDOR_ACCOUNT
  );
}

/**
 * The stored configuration is display-only and vendor-reported, so a row written
 * by a build with a different shape is dropped rather than trusted.
 */
function parseEffectiveConfiguration(raw: string | null): ExternalAgentConfiguration | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return Value.Check(ExternalAgentConfigurationSchema, parsed) ? parsed : null;
  } catch {
    return null;
  }
}
