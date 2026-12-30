import { externalActivityStatusForTerminal } from '@mangostudio/shared/external-agents';
import { ASK_USER_QUESTION_TOOL_NAME } from '@mangostudio/shared/questions';
import { TODO_WRITE_TOOL_NAME } from '@mangostudio/shared/todos';
import type { ExternalActivityPart, MessagePart } from '@mangostudio/shared/types';
import { type ComponentProps, useMemo } from 'react';

import type { ToolIdentityResolver } from '@/features/environments/identity/use-tool-identities';
import { useSubagentCardsVisible } from '@/hooks/use-chat-display-settings';

import type { TurnStatus } from '../lib/turn-status';
import { ContinuationEventMarker } from './ContinuationEventMarker';
import { ElicitationCard } from './ElicitationCard';
import { ExternalActivityBlock } from './ExternalActivityBlock';
import { ExternalApprovalCard } from './ExternalApprovalCard';
import { ExternalNoticeBlock } from './ExternalNoticeBlock';
import { ExternalSteerPartBlock } from './ExternalSteerPartBlock';
import { findLatestFileChangeId } from './file-change-preview';
import { GeneratedImagePart } from './GeneratedImagePart';
import { McpMediaPartBlock } from './McpMediaPartBlock';
import { AssistantProsePart } from './parts/AssistantProsePart';
import { ErrorPart } from './parts/ErrorPart';
import { ExternalTurnFooter } from './parts/ExternalTurnFooter';
import { SubagentTracePart } from './parts/SubagentTracePart';
import { ToolCallPart } from './parts/ToolCallPart';
import { TurnWorkingRow } from './parts/TurnWorkingRow';
import { QuestionCard } from './QuestionCard';
import { SystemEventMarker } from './SystemEventMarker';
import { ThinkingBlock } from './ThinkingBlock';
import { TimelineItem } from './TimelineItem';
import { TodoListPart } from './TodoListPart';
import { planToolGroups } from './tool-call-grouping';
import { collectRetriedCallIds, ToolCallRetryProvider } from './ToolCallRetryContext';

/**
 * Folds each `tool_loop_exhausted` system event into the error part that follows it.
 *
 * The turn reports that failure twice — the event carries the numbers ("Reached N iterations
 * with M pending tool calls"), the error part the sentence — and drawing both put a red-glyph
 * divider directly above a danger card that said the same thing. The card carries the failure
 * and the event's detail becomes its second line; an event with no error after it (a row a
 * different build wrote) still draws as its own marker rather than vanishing.
 */
function pairLoopExhaustion(parts: readonly MessagePart[]): {
  detailByError: ReadonlyMap<number, string | undefined>;
  folded: ReadonlySet<number>;
} {
  const detailByError = new Map<number, string | undefined>();
  const folded = new Set<number>();
  parts.forEach((part, idx) => {
    if (part.type !== 'system_event' || part.event !== 'tool_loop_exhausted') return;
    const errorIdx = parts.findIndex((later, laterIdx) => laterIdx > idx && later.type === 'error');
    if (errorIdx === -1 || detailByError.has(errorIdx)) return;
    detailByError.set(errorIdx, part.detail);
    folded.add(idx);
  });
  return { detailByError, folded };
}

interface MessagePartsProps {
  parts: MessagePart[];
  messageId: string;
  isStreaming: boolean;
  /** Derived once per row by `AssistantMessageBlock`, not recomputed here. */
  status: TurnStatus;
  /** The chat an approval would be answered against; absent makes cards inert. */
  chatId?: string | null;
  /** Present only while question cards are answerable (last message, idle). */
  onQuestionSubmit?: (prompt: string) => void;
  /** Resolved once per feed by `ChatFeed`, threaded down to the activity row. */
  toolIdentities: ToolIdentityResolver;
  /**
   * toolCallId of the feed's most recent file mutation, resolved once by
   * `ChatFeed` so the collapse_older mode keeps one diff card open for the whole
   * conversation. `null` means the feed has no mutation. Leave it `undefined`
   * where a message renders outside a feed (a preview): the latest mutation of
   * this message's own parts is used instead.
   */
  latestFileChangeId?: string | null;
}

/**
 * An activity stored as running under a turn that ended takes the turn's outcome.
 * Hubs before this one settled the turn after a restart but not its activities,
 * and those rows would read "Running" for good.
 */
function settledActivity(
  part: ExternalActivityPart,
  turn: MessagePart | undefined
): ExternalActivityPart {
  if (part.status !== 'running' || turn?.type !== 'external_turn') return part;
  if (turn.status !== 'terminal' || turn.terminalReason === undefined) return part;
  return { ...part, status: externalActivityStatusForTerminal(turn.terminalReason) };
}

/** Reads the setting here, so a message without sub-agents does not wait on it. */
function SubagentTraceItem({ part }: ComponentProps<typeof SubagentTracePart>) {
  if (!useSubagentCardsVisible()) return null;
  return (
    <TimelineItem variant="block">
      <SubagentTracePart part={part} />
    </TimelineItem>
  );
}

export function MessageParts({
  parts,
  messageId,
  isStreaming,
  status,
  chatId = null,
  onQuestionSubmit,
  toolIdentities,
  latestFileChangeId: feedLatestFileChangeId,
}: MessagePartsProps) {
  const { groups, consumed } = useMemo(
    () => planToolGroups(parts, isStreaming),
    [parts, isStreaming]
  );
  // Only a message rendered outside a feed pays for its own scan.
  const ownLatestFileChangeId = useMemo(
    () => (feedLatestFileChangeId === undefined ? findLatestFileChangeId(parts) : null),
    [feedLatestFileChangeId, parts]
  );
  const latestFileChangeId =
    feedLatestFileChangeId === undefined ? ownLatestFileChangeId : feedLatestFileChangeId;
  const loopExhaustion = useMemo(() => pairLoopExhaustion(parts), [parts]);
  // The turn record is written first so nothing is ever a bare text blob with no
  // record of who produced it, but it *reads* as a summary, so it renders last.
  const externalTurn = useMemo(() => parts.find((part) => part.type === 'external_turn'), [parts]);
  // A turn the person stopped is told so once, on its closing line. Marking the
  // prose it cut off as well said the same thing a third time, beside the row's
  // own "Cancelled".
  const stoppedByUser =
    externalTurn?.type === 'external_turn' && externalTurn.terminalReason === 'cancelled-by-user';
  const retriedCallIds = useMemo(() => collectRetriedCallIds(parts), [parts]);
  const timeline = (
    <>
      <div className="chat-timeline min-w-0">
        {parts.map((part, idx) => {
          switch (part.type) {
            case 'external_turn':
              return null;
            // Owns its own timeline item: the vendor's status decides the node
            // tone, the same way a MangoStudio tool call does.
            case 'external_activity':
              return (
                <ExternalActivityBlock
                  key={`${part.callId}-activity`}
                  part={settledActivity(part, externalTurn)}
                  toolIdentities={toolIdentities}
                />
              );
            case 'external_approval':
              return (
                <TimelineItem key={`${part.requestId}-approval`} variant="card">
                  <ExternalApprovalCard part={part} chatId={chatId} />
                </TimelineItem>
              );
            case 'external_steer':
              return (
                <TimelineItem key={`${part.clientMessageId}-steer`} variant="block">
                  <ExternalSteerPartBlock part={part} />
                </TimelineItem>
              );
            case 'external_notice':
              return (
                <TimelineItem
                  // eslint-disable-next-line react/no-array-index-key -- message parts do not expose stable ids
                  key={`${messageId}-notice-${idx}`}
                  variant="card"
                >
                  <ExternalNoticeBlock part={part} />
                </TimelineItem>
              );
            case 'thinking': {
              const blockId = `${messageId}-thinking-${idx}`;
              // A thought is over the moment anything follows it: the reducer
              // only ever extends the *trailing* part of a stream, so once a
              // part of another kind is appended this one can never grow
              // again — which is why `livePartIndex` can be purely
              // positional. Asking instead whether a *later thinking part*
              // exists left the finished thought pulsing, expanded and
              // uncounted for the rest of the turn.
              return (
                <ThinkingBlock
                  key={blockId}
                  messageId={blockId}
                  text={part.text}
                  isStreaming={idx === status.livePartIndex}
                  incomplete={stoppedByUser ? undefined : part.incomplete}
                />
              );
            }
            case 'tool_call': {
              // The question card and the todo checklist supersede the generic
              // collapsed tool block for their calls, and a call already drawn
              // by an earlier group renders nothing here.
              if (part.name === ASK_USER_QUESTION_TOOL_NAME) return null;
              if (part.name === TODO_WRITE_TOOL_NAME) return null;
              if (consumed.has(idx)) return null;

              return (
                <ToolCallPart
                  key={part.toolCallId}
                  part={part}
                  parts={parts}
                  index={idx}
                  isStreaming={isStreaming}
                  group={groups.get(idx)}
                  latestFileChangeId={latestFileChangeId}
                />
              );
            }
            case 'tool_result':
              return null;
            case 'generated_image':
              return (
                <TimelineItem key={part.imageId} variant="block">
                  <GeneratedImagePart part={part} />
                </TimelineItem>
              );
            case 'mcp_media':
              return (
                <TimelineItem key={`${part.toolCallId}-${part.url}`} variant="block">
                  <McpMediaPartBlock part={part} />
                </TimelineItem>
              );
            case 'question': {
              const onSubmit = isStreaming ? undefined : onQuestionSubmit;
              return (
                <TimelineItem
                  key={`${part.toolCallId}-question`}
                  variant="card"
                  tone={onSubmit ? 'active' : 'muted'}
                >
                  <QuestionCard messageId={messageId} part={part} onSubmit={onSubmit} />
                </TimelineItem>
              );
            }
            case 'mcp_elicitation':
              return (
                <TimelineItem
                  key={part.elicitationId}
                  variant="card"
                  tone={part.status === 'pending' ? 'active' : 'muted'}
                >
                  <ElicitationCard part={part} />
                </TimelineItem>
              );
            case 'todo':
              return (
                <TimelineItem key={`${part.toolCallId}-todo`} variant="card">
                  <TodoListPart part={part} />
                </TimelineItem>
              );
            // The interrupted-turn notice above the composer speaks for the
            // checkpoint; it is a turn-level fact, not a timeline row.
            case 'turn_checkpoint':
              return null;
            case 'subagent_trace':
              return (
                <SubagentTraceItem
                  // eslint-disable-next-line react/no-array-index-key -- message parts do not expose stable ids
                  key={`${messageId}-subagent-${idx}`}
                  part={part}
                />
              );
            case 'text':
              return (
                <TimelineItem
                  // Message parts are append-only and position-stable, so the
                  // ordinal index is a valid identity. No part-level ID exists.
                  // eslint-disable-next-line react/no-array-index-key -- message parts do not expose stable ids
                  key={`${messageId}-text-${idx}`}
                  variant="bubble"
                >
                  <AssistantProsePart
                    text={part.text}
                    isStreaming={idx === status.livePartIndex}
                    incomplete={stoppedByUser ? undefined : part.incomplete}
                  />
                </TimelineItem>
              );
            case 'system_event':
              if (loopExhaustion.folded.has(idx)) return null;
              return (
                <TimelineItem
                  // eslint-disable-next-line react/no-array-index-key -- message parts do not expose stable ids
                  key={`${messageId}-se-${idx}`}
                  variant="divider"
                >
                  <SystemEventMarker event={part.event} detail={part.detail} />
                </TimelineItem>
              );
            case 'continuation_transition':
              return (
                <TimelineItem
                  // eslint-disable-next-line react/no-array-index-key -- message parts do not expose stable ids
                  key={`${messageId}-ct-${idx}`}
                  variant="divider"
                >
                  <ContinuationEventMarker
                    provider={part.provider}
                    modelName={part.modelName}
                    fromProvider={part.fromProvider}
                    fromMode={part.fromMode}
                    toMode={part.toMode}
                    reasonCode={part.reasonCode}
                    recovered={part.recovered}
                  />
                </TimelineItem>
              );
            case 'error':
              return (
                <TimelineItem
                  // eslint-disable-next-line react/no-array-index-key -- message parts do not expose stable ids
                  key={`${messageId}-error-${idx}`}
                  variant="card"
                  tone="error"
                >
                  <ErrorPart
                    text={part.text}
                    unavailableReason={part.unavailableReason}
                    remedy={part.remedy}
                    requiredVersion={part.requiredVersion}
                    code={part.code}
                    detail={loopExhaustion.detailByError.get(idx)}
                  />
                </TimelineItem>
              );
            default: {
              // Every kind of `MessagePart` is handled above; adding one to the
              // union is a type error here. A part persisted by a newer server
              // still renders nothing rather than breaking the feed.
              const _exhaustive: never = part;
              void _exhaustive;
              return null;
            }
          }
        })}
        {status.showWorkingRow ? <TurnWorkingRow /> : null}
      </div>
      {externalTurn?.type === 'external_turn' ? <ExternalTurnFooter part={externalTurn} /> : null}
    </>
  );
  // Without a chat there is nowhere to send a retry, so the cards stay inert.
  return chatId === null ? (
    timeline
  ) : (
    <ToolCallRetryProvider chatId={chatId} messageId={messageId} retriedCallIds={retriedCallIds}>
      {timeline}
    </ToolCallRetryProvider>
  );
}
