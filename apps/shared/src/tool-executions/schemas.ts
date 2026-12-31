import Type, { type Static } from 'typebox';

export const ToolExecutionStatusSchema = Type.Union([
  Type.Literal('queued'),
  Type.Literal('running'),
  Type.Literal('awaiting_user'),
  Type.Literal('succeeded'),
  Type.Literal('failed'),
  Type.Literal('cancelled'),
  Type.Literal('timed_out'),
]);

export type ToolExecutionStatus = Static<typeof ToolExecutionStatusSchema>;

export const TOOL_EXECUTION_STATUSES: readonly ToolExecutionStatus[] =
  ToolExecutionStatusSchema.anyOf.map((literal) => literal.const);

export const ToolExecutionSourceSchema = Type.Union([
  Type.Literal('builtin'),
  Type.Literal('skill'),
  Type.Literal('mcp'),
  Type.Literal('subagent'),
]);

export type ToolExecutionSource = Static<typeof ToolExecutionSourceSchema>;

export const TOOL_EXECUTION_SOURCES: readonly ToolExecutionSource[] =
  ToolExecutionSourceSchema.anyOf.map((literal) => literal.const);

export const ToolExecutionReasonCodeSchema = Type.Union([
  Type.Literal('timeout'),
  Type.Literal('user_cancelled'),
  Type.Literal('turn_aborted'),
  Type.Literal('not_allowed'),
  Type.Literal('tool_disabled'),
  Type.Literal('unknown_tool'),
  Type.Literal('validation_failed'),
  Type.Literal('server_closed'),
  Type.Literal('execution_error'),
  Type.Literal('outcome_unknown'),
]);

export type ToolExecutionReasonCode = Static<typeof ToolExecutionReasonCodeSchema>;

/**
 * Safe, enumerable explanation for a terminal transition. Free-text detail
 * never travels in the snapshot; the sanitized error message lives in the
 * matching tool_result content instead.
 */
export const TOOL_EXECUTION_REASON_CODES: readonly ToolExecutionReasonCode[] =
  ToolExecutionReasonCodeSchema.anyOf.map((literal) => literal.const);

/**
 * The one vocabulary for whether running a call again is safe: `safe_read`
 * changes nothing, `confirmation_required` may change something the reader
 * should approve, `unknown` is a tool the hub cannot vouch for. Turn recovery
 * and the tool card's Retry both speak it.
 */
export const ToolRetrySafetySchema = Type.Union([
  Type.Literal('safe_read'),
  Type.Literal('confirmation_required'),
  Type.Literal('unknown'),
]);
export type ToolRetrySafety = Static<typeof ToolRetrySafetySchema>;

export const TOOL_RETRY_SAFETY_VALUES: readonly ToolRetrySafety[] = ToolRetrySafetySchema.anyOf.map(
  (literal) => literal.const
);

/**
 * Provider-independent lifecycle snapshot of one tool call, persisted on the
 * `tool_call` message part and streamed on every transition. Timestamps are
 * wall-clock epoch millis; `durationMs` is measured from monotonic time by the
 * execution owner, so it stays correct across clock adjustments.
 */
export const ToolExecutionSnapshotSchema = Type.Object({
  status: ToolExecutionStatusSchema,
  source: ToolExecutionSourceSchema,
  queuedAt: Type.Number(),
  startedAt: Type.Optional(Type.Number()),
  awaitingUserAt: Type.Optional(Type.Number()),
  finishedAt: Type.Optional(Type.Number()),
  durationMs: Type.Optional(Type.Number({ minimum: 0 })),
  /**
   * The wall-clock budget the call started under, in millis. Recorded when the
   * call starts running so a settled card can name the limit a timeout hit even
   * after the setting changed; absent when no timer governs the call and on
   * parts persisted before this field existed.
   */
  timeoutMs: Type.Optional(Type.Number({ exclusiveMinimum: 0 })),
  /**
   * What the hub knew about running this call again when it started, so a settled
   * card can offer Retry without asking the registry. Absent on calls that never
   * started and on parts persisted before this field existed; those offer no retry.
   */
  retrySafety: Type.Optional(ToolRetrySafetySchema),
  reasonCode: Type.Optional(ToolExecutionReasonCodeSchema),
});

export type ToolExecutionSnapshot = Static<typeof ToolExecutionSnapshotSchema>;
