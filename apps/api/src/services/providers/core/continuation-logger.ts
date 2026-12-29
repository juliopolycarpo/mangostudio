/**
 * Structured continuation observability.
 *
 * Replaces scattered console.warn calls with typed, machine-parseable log
 * entries for operator debugging, monitoring, and audit trails.
 *
 * All functions return void — they only log. No side effects beyond the log call.
 */

import type { ContinuationReasonCode, ProviderType } from '@mangostudio/shared/types';

import { createDiagnosticLogger } from '../../../lib/logger';

type LogMetadata = Record<string, string | number | boolean>;
const continuationLogger = createDiagnosticLogger('continuation');

/** A healthy turn: detail for whoever is tracing continuation, nothing to act on. */
function logTrace(event: string, metadata: LogMetadata): void {
  continuationLogger.debug(event, metadata);
}

/** A turn that lost its provider continuation and fell back. */
function logFallback(event: string, metadata: LogMetadata): void {
  continuationLogger.warn(event, metadata);
}

function logError(event: string, metadata: LogMetadata): void {
  continuationLogger.error(event, metadata);
}

export interface DegradeParams {
  chatId: string;
  provider: ProviderType;
  model: string;
  from: string;
  to: string;
  reason: string;
  reasonCode: ContinuationReasonCode;
  fromProvider?: ProviderType;
}

export function logDegrade(params: DegradeParams): void {
  logFallback('degrade', {
    chatId: params.chatId,
    provider: params.provider,
    model: params.model,
    from: params.from,
    to: params.to,
    reason: params.reason,
    reasonCode: params.reasonCode,
    ...(params.fromProvider ? { fromProvider: params.fromProvider } : {}),
  });
}

export interface ValidContinuationParams {
  chatId: string;
  provider: ProviderType;
  model: string;
  mode: string;
}

export function logValidContinuation(params: ValidContinuationParams): void {
  logTrace('valid_continue', {
    chatId: params.chatId,
    provider: params.provider,
    model: params.model,
    mode: params.mode,
  });
}

export interface StateUpdateParams {
  chatId: string;
  provider: ProviderType;
  mode: string;
  hasCursor: boolean;
}

export function logStateUpdate(params: StateUpdateParams): void {
  logTrace('updated', {
    chatId: params.chatId,
    provider: params.provider,
    mode: params.mode,
    hasCursor: params.hasCursor,
  });
}

export interface PersistenceErrorParams {
  chatId: string;
  error: string;
  phase: string;
}

export function logPersistenceError(params: PersistenceErrorParams): void {
  logError('persist_error', {
    chatId: params.chatId,
    error: params.error,
    phase: params.phase,
  });
}

export interface ContextInfoParams {
  chatId: string;
  provider: ProviderType;
  model: string;
  inputTokens: number;
  limit: number;
  ratio: number;
  mode: string;
}

export function logContextInfo(params: ContextInfoParams): void {
  logTrace('context', {
    chatId: params.chatId,
    provider: params.provider,
    model: params.model,
    inputTokens: params.inputTokens,
    limit: params.limit,
    ratio: params.ratio,
    mode: params.mode,
  });
}

export interface ProviderDegradeParams {
  chatId?: string;
  provider: string;
  model?: string;
  reason: string;
  reasonCode: ContinuationReasonCode;
  status?: number | string;
  toolResults?: boolean;
}

export function logProviderDegrade(params: ProviderDegradeParams): void {
  logFallback('provider_degrade', {
    ...(params.chatId ? { chatId: params.chatId } : {}),
    provider: params.provider,
    ...(params.model ? { model: params.model } : {}),
    reason: params.reason,
    reasonCode: params.reasonCode,
    ...(params.status !== undefined ? { status: params.status } : {}),
    ...(params.toolResults !== undefined ? { toolResults: params.toolResults } : {}),
  });
}
