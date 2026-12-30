/**
 * The pieces more than one method family is built from: the snapshot shapes a
 * mutating filesystem call records, and the parameter base every one of them
 * extends.
 *
 * Schema-first, like the families that import it — the schema is the source and
 * the type is `Static<>` of it. The one exception is documented where it sits.
 */

import Type, { type Static, type TSchema } from 'typebox';

import { ReadonlyArraySchema } from '../../schema-helpers';
import { RuntimePathPolicyParamsSchema } from '../path-policy';

/** `afterHash` of a path that does not exist, so "absent" is a value like any other. */
export const RUNTIME_ABSENT_HASH = 'absent';

/**
 * A method that takes nothing.
 *
 * Still an object rather than nothing at all: the protocol's `req` frame
 * requires `params`, and an empty object is the shape a later release adds an
 * optional member to without becoming a new method.
 */
export const RuntimeNoParamsSchema = Type.Object({});
export type RuntimeNoParams = Static<typeof RuntimeNoParamsSchema>;

/**
 * A method that answers "done" and nothing else.
 *
 * `ok` is a literal rather than a boolean because there is no false: a method
 * that did not do the thing refuses with an error, so a payload carrying
 * `ok: false` would be a peer that has misunderstood the contract.
 */
export const RuntimeAckResultSchema = Type.Object({ ok: Type.Literal(true) });
export type RuntimeAckResult = Static<typeof RuntimeAckResultSchema>;

export type {
  ExternalAgentAckResult,
  ExternalAgentCancelParams,
  ExternalAgentCloseParams,
  ExternalAgentDiscoverParams,
  ExternalAgentDiscoverResult,
  ExternalAgentEventEnvelope,
  ExternalAgentListSessionsParams,
  ExternalAgentListSessionsResult,
  ExternalAgentOpenParams,
  ExternalAgentOpenResult,
  ExternalAgentRefreshAccountUsageParams,
  ExternalAgentRefreshAccountUsageResult,
  ExternalAgentRespondParams,
  ExternalAgentStartReviewParams,
  ExternalAgentStartReviewResult,
  ExternalAgentSteerParams,
  ExternalAgentSteerResult,
  ExternalAgentTurnParams,
  ExternalAgentTurnResult,
} from '../../external-agents';

/**
 * Largest file a checkpoint may hold. A file past it is refused before the call
 * changes anything, with a `snapshot_too_large` error naming its size. Absent
 * means the runtime's default; the runtime clamps a larger value to its ceiling.
 */
export const RuntimeSnapshotMaxBytesSchema = Type.Integer({
  minimum: 1,
  description:
    'Largest file a checkpoint may hold, in bytes. A larger file is refused before anything changes.',
});

/**
 * POSIX permission bits of a file, set-ID and sticky included. Absent on
 * Windows, which has none, and from a runtime that predates the member: a
 * restored file then gets the default permissions of a new one.
 */
export const RuntimeFileModeSchema = Type.Integer({
  minimum: 0,
  maximum: 0o7777,
  description: 'POSIX permission bits of the file, 0 to 4095.',
});

/**
 * Whose file it is: owner, group and, on Linux, the POSIX access list; on Windows
 * the file's own access list, if it has one. Only the runtime that wrote the
 * value reads it. Absent from a runtime that predates the member.
 */
export const RuntimeFileOwnerSchema = Type.String({
  description: 'Owner, group and access list of the file, opaque to the hub.',
});

/**
 * What a path held before a mutation touched it, when the call asked for a snapshot.
 *
 * A small file's bytes ride inline as `contentBase64`. A larger one is staged on
 * the runtime instead: `stagedId` names the copy and `sizeBytes` its length, and
 * the caller pulls it with `snapshot.read-chunk` and frees it with
 * `snapshot.release`. `hash` is the SHA-256 of the whole content either way.
 */
export const RuntimeBeforeSnapshotSchema = Type.Object({
  exists: Type.Boolean(),
  contentBase64: Type.Optional(Type.String()),
  hash: Type.Optional(Type.String()),
  sizeBytes: Type.Optional(Type.Integer({ minimum: 0 })),
  stagedId: Type.Optional(Type.String()),
  mode: Type.Optional(RuntimeFileModeSchema),
  owner: Type.Optional(RuntimeFileOwnerSchema),
});
export type RuntimeBeforeSnapshot = Static<typeof RuntimeBeforeSnapshotSchema>;

export const RuntimeMutationSnapshotSchema = Type.Object({
  path: Type.String(),
  op: Type.Union([
    Type.Literal('create'),
    Type.Literal('delete'),
    Type.Literal('edit'),
    Type.Literal('move'),
  ]),
  movedTo: Type.Optional(Type.String()),
  before: RuntimeBeforeSnapshotSchema,
  /** {@link RUNTIME_ABSENT_HASH} when the path no longer exists. */
  afterHash: Type.String(),
});
export type RuntimeMutationSnapshot = Static<typeof RuntimeMutationSnapshotSchema>;

/**
 * A mutating filesystem result paired with the snapshots the checkpoint ledger
 * needs, over whichever result shape the method itself returns.
 *
 * @example
 * const schema = RuntimeMutationResultSchema(RuntimeWriteFileResultSchema);
 */
export function RuntimeMutationResultSchema<T extends TSchema>(result: T) {
  return Type.Object({
    result,
    mutations: ReadonlyArraySchema(RuntimeMutationSnapshotSchema),
  });
}

/**
 * The one shape in this directory that is not `Static<>` of a schema.
 *
 * It is generic over the *value* a method returns, and TypeScript has no way to
 * express `Static<>` of a schema factory without applying it first. Callers
 * name it with a result type (`RuntimeMutationResult<RuntimeWriteFileResult>`),
 * not with a schema, so the alias is what they can actually use. The schema
 * half is {@link RuntimeMutationResultSchema} and the two are kept in step by
 * the contract, which builds every mutating method's result from the factory.
 */
export interface RuntimeMutationResult<T> {
  readonly result: T;
  readonly mutations: readonly RuntimeMutationSnapshot[];
}

/** Parameter base of every mutating filesystem method. */
export const RuntimeMutationParamsSchema = Type.Interface([RuntimePathPolicyParamsSchema], {
  chatId: Type.String(),
  captureSnapshot: Type.Boolean({
    description:
      'When true, the runtime also requires fsRead and checkpoints consent because the result returns prior file bytes for checkpointing.',
  }),
  snapshotMaxBytes: Type.Optional(RuntimeSnapshotMaxBytesSchema),
});
