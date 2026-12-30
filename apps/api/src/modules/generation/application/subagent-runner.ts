import type { AgentProfile } from '@mangostudio/shared/agents';

import { raceAgainstAbort } from '../../../lib/abort-race';
import { getAgentProfile } from '../../agents/application/agent-settings-service';
import { listDelegableAgents } from '../../agents/application/subagents-prompt-section';
import { AgentSettingsError } from '../../agents/domain/agent-profile';
import {
  assembleSubagentResult,
  attributeCredentialRejection,
  createFailedResult,
  enforceSubagentRunResult,
  logSubagentError,
  logSubagentEvent,
  prepareSubagentTurn,
  recoverSubagentSummary,
  runSubagentStreamLoop,
  type SubagentTurnSession,
} from './subagent-turn-stages';
import {
  type DelegateToSubagentRequest,
  SUBAGENT_ABORT_CODE,
  SUBAGENT_EMPTY_TEXT_FALLBACK,
  SUBAGENT_FAILED_CODE,
  SUBAGENT_TIMEOUT_CODE,
  SubagentCredentialRejectedError,
  SubagentDelegationError,
  SubagentModelUnavailableError,
  type SubagentProgressEvent,
  type SubagentRunResult,
  type SubagentRuntimeInput,
  type SubagentStatus,
} from './subagent-turn-types';
import { describeTurnFailure } from './turn-failure';

export {
  type DelegateToSubagentRequest,
  SUBAGENT_EMPTY_TEXT_FALLBACK,
  SubagentCredentialRejectedError,
  SubagentDelegationError,
  SubagentModelUnavailableError,
  type SubagentProgressEvent,
  type SubagentRunResult,
  type SubagentRuntimeInput,
  type SubagentStatus,
};

export async function runSubagentTurn(input: SubagentRuntimeInput): Promise<SubagentRunResult> {
  assertDelegationAllowed(input);

  const startedAt = Date.now();
  const targetProfile = await loadTargetProfile(input);
  await assertTargetAllowed(input, targetProfile);
  logSubagentEvent('start', {
    chatId: input.chatId,
    userId: input.userId,
    parentAgentId: input.parentAgentProfile.id,
    targetAgentId: targetProfile.id,
    depth: input.depth,
  });
  input.onEvent?.({
    type: 'started',
    agentId: targetProfile.id,
    agentName: targetProfile.name,
    task: input.request.task,
  });

  let session: SubagentTurnSession | undefined;
  const childAbort = createLinkedAbortController(input.signal);
  const deadline = new AbortController();
  const timeout = setTimeout(() => {
    childAbort.controller.abort(SUBAGENT_TIMEOUT_CODE);
    deadline.abort();
  }, input.settings.timeoutMs);

  try {
    // Stop may land while the profile was loading: do not start the child at all.
    if (childAbort.controller.signal.aborted) {
      throw new SubagentDelegationError('Subagent aborted.', 'ABORTED');
    }
    // Only the deadline abandons a running child. After a Stop the child still
    // gets to wind down, so a file write in flight finishes before the parent
    // turn is finalized and its checkpoint is sealed.
    const result = await raceAgainstAbort(
      executeSubagentTurn(
        { ...input, targetProfile, signal: childAbort.controller.signal },
        (prepared) => {
          session = prepared;
        }
      ),
      deadline.signal,
      () => new SubagentDelegationError(describeTimeout(input.settings.timeoutMs), 'TIMEOUT')
    );
    if (!result.summary.trim()) {
      logSubagentEvent('empty_response_synthesized', {
        chatId: input.chatId,
        userId: input.userId,
        parentAgentId: input.parentAgentProfile.id,
        targetAgentId: result.agentId,
        toolCallCount: result.tools.length,
      });
    }
    const enforced = enforceSubagentRunResult(result);
    // If the original result had no summary, we synthesized a fallback, so emit it as text.
    if (!result.summary.trim()) {
      input.onEvent?.({ type: 'text', agentId: enforced.agentId, text: enforced.summary });
    }
    input.onEvent?.(
      enforced.error
        ? {
            type: 'failed',
            agentId: enforced.agentId,
            agentName: enforced.agentName,
            error: enforced.error.message,
          }
        : {
            type: 'completed',
            agentId: enforced.agentId,
            agentName: enforced.agentName,
            summary: enforced.summary,
            toolCallCount: enforced.toolCallCount,
          }
    );
    logSubagentEvent(enforced.status, {
      chatId: input.chatId,
      userId: input.userId,
      parentAgentId: input.parentAgentProfile.id,
      targetAgentId: enforced.agentId,
      status: enforced.status,
      toolCallCount: enforced.toolCallCount,
      summaryLength: enforced.summary.length,
      durationMs: enforced.durationMs,
    });
    return enforced;
  } catch (error) {
    const normalized = normalizeSubagentFailure(
      error,
      childAbort.controller.signal,
      input.settings.timeoutMs
    );
    input.onEvent?.({
      type: 'failed',
      agentId: targetProfile.id,
      agentName: targetProfile.name,
      error: normalized.message,
    });
    const failed = createFailedResult({
      profile: targetProfile,
      session,
      status: normalized.status,
      code: normalized.code,
      message: normalized.message,
      durationMs: Date.now() - startedAt,
    });
    logSubagentError('failed', {
      chatId: input.chatId,
      userId: input.userId,
      parentAgentId: input.parentAgentProfile.id,
      targetAgentId: targetProfile.id,
      status: failed.status,
      code: normalized.code,
      message: normalized.rawMessage ?? normalized.message,
      toolCallCount: failed.toolCallCount,
      durationMs: failed.durationMs,
    });
    return failed;
  } finally {
    clearTimeout(timeout);
    childAbort.dispose();
  }
}

function assertDelegationAllowed(input: SubagentRuntimeInput): void {
  if (!input.settings.enabled) {
    throw new SubagentDelegationError('Multi-agent delegation is disabled.', 'DISABLED');
  }
  if (input.depth >= input.settings.maxDepth) {
    throw new SubagentDelegationError('Maximum delegation depth reached.', 'MAX_DEPTH');
  }
}

/** Ends a refusal with the ids the model can use instead. */
async function allowedSubagentsHint(input: SubagentRuntimeInput): Promise<string> {
  const agents = await listDelegableAgents(input.db, input.userId, input.parentAgentProfile);
  if (agents.length === 0) return 'This agent has no subagent it can delegate to.';
  return `Allowed subagent ids: ${agents.map((agent) => agent.id).join(', ')}.`;
}

/**
 * Loads the agent to delegate to. A parent keeps the id of an agent that was
 * deleted since, and the model needs to hear which one is gone to pick another.
 */
async function loadTargetProfile(input: SubagentRuntimeInput): Promise<AgentProfile> {
  const { agentId } = input.request;
  try {
    return await getAgentProfile(input.db, input.userId, agentId);
  } catch (error) {
    if (error instanceof AgentSettingsError && error.code === 'NOT_FOUND') {
      throw new SubagentDelegationError(
        `Agent "${agentId}" does not exist. It may have been deleted. ${await allowedSubagentsHint(input)}`,
        'TARGET_NOT_FOUND'
      );
    }
    throw error;
  }
}

async function assertTargetAllowed(
  input: SubagentRuntimeInput,
  target: AgentProfile
): Promise<void> {
  if (!input.parentAgentProfile.subagentIds.includes(target.id)) {
    throw new SubagentDelegationError(
      `Agent "${target.id}" is not in the parent agent subagent allowlist. ${await allowedSubagentsHint(input)}`,
      'TARGET_NOT_ALLOWED'
    );
  }
  if (target.role !== 'subagent' && target.role !== 'both') {
    throw new SubagentDelegationError(
      `Agent "${target.id}" cannot be used as a subagent. ${await allowedSubagentsHint(input)}`,
      'INVALID_ROLE'
    );
  }
}

/**
 * Execute one subagent turn by orchestrating the stage functions: prepare,
 * stream, recover, and assemble. `onPrepared` hands out the session, which the
 * caller needs when the run fails or is abandoned.
 */
async function executeSubagentTurn(
  input: SubagentRuntimeInput & {
    readonly targetProfile: AgentProfile;
    readonly signal: AbortSignal;
  },
  onPrepared: (session: SubagentTurnSession) => void
): Promise<SubagentRunResult> {
  const startedAt = Date.now();
  const session = await prepareSubagentTurn(input);
  onPrepared(session);
  try {
    return await runPreparedSubagentTurn(session, startedAt);
  } catch (error) {
    // Only here is the model known, so the rejected key is attributed to the
    // agent, model and connector before the failure reaches normalization.
    throw await attributeCredentialRejection(session, error);
  }
}

async function runPreparedSubagentTurn(
  session: SubagentTurnSession,
  startedAt: number
): Promise<SubagentRunResult> {
  const loop = await runSubagentStreamLoop(session);
  let summaryError: string | undefined;

  const hasText = session.summary.trim() !== '';
  if (loop.unansweredToolResults || (!hasText && session.tools.length > 0)) {
    const recovered = await recoverSubagentSummary(session, loop);
    summaryError = recovered.error;
    if (recovered.text.trim()) {
      session.summary += hasText ? `\n\n${recovered.text}` : recovered.text;
    }
  }

  return assembleSubagentResult(session, Date.now() - startedAt, summaryError);
}

interface LinkedAbortController {
  readonly controller: AbortController;
  readonly dispose: () => void;
}

const noop = (): void => undefined;

function createLinkedAbortController(parent?: AbortSignal): LinkedAbortController {
  const controller = new AbortController();
  if (!parent) return { controller, dispose: noop };
  if (parent.aborted) {
    controller.abort(SUBAGENT_ABORT_CODE);
    return { controller, dispose: noop };
  }
  const onParentAbort = () => controller.abort(SUBAGENT_ABORT_CODE);
  parent.addEventListener('abort', onParentAbort, { once: true });
  return {
    controller,
    dispose: () => parent.removeEventListener('abort', onParentAbort),
  };
}

function describeTimeout(timeoutMs: number): string {
  return `Subagent timed out after ${timeoutMs}ms.`;
}

function normalizeSubagentFailure(
  error: unknown,
  signal: AbortSignal,
  timeoutMs: number
): {
  status: Exclude<SubagentStatus, 'completed'>;
  code: string;
  message: string;
  /** The error's own text, for the hub log only: it can quote a key or a path. */
  rawMessage?: string;
} {
  if (signal.aborted && signal.reason === SUBAGENT_TIMEOUT_CODE) {
    return { status: 'timeout', code: SUBAGENT_TIMEOUT_CODE, message: describeTimeout(timeoutMs) };
  }
  if (signal.aborted) {
    return { status: 'aborted', code: SUBAGENT_ABORT_CODE, message: 'Subagent aborted.' };
  }
  if (
    error instanceof SubagentModelUnavailableError ||
    error instanceof SubagentCredentialRejectedError
  ) {
    return { status: 'failed', code: error.code, message: error.message };
  }
  // The message becomes the summary the parent model reads, so it is never blank.
  if (error instanceof Error && error.message.trim()) {
    const { message, rawMessage } = describeTurnFailure(error);
    return { status: 'failed', code: SUBAGENT_FAILED_CODE, message, rawMessage };
  }
  return { status: 'failed', code: SUBAGENT_FAILED_CODE, message: 'Subagent failed.' };
}
