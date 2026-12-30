/**
 * Connector API mutation functions.
 */

import type {
  ChatGptOAuthStatus,
  ChatGptUsageHistoryResponse,
  ChatGptUsageStatsResponse,
  ChatGptUsageWindowKey,
  Connector,
  RedeemChatGptResetCreditResponse,
  StartChatGptOAuthBody,
  StartChatGptOAuthResponse,
  UpdateConnectorModelsBody,
} from '@mangostudio/shared/connectors';
import type { RemovalResponse } from '@mangostudio/shared/secrets';

import { client } from '@/lib/api-client';
import { tabWriterHeaders } from '@/lib/realtime/writer-id';
import { unwrapApi } from '@/lib/utils';

export function addConnector(
  body: Parameters<typeof client.api.settings.connectors.post>[0]
): Promise<Connector> {
  return unwrapApi(client.api.settings.connectors.post(body, { headers: tabWriterHeaders() }));
}

export function deleteConnector(id: string): Promise<RemovalResponse> {
  return unwrapApi(
    client.api.settings.connectors({ id }).delete(undefined, { headers: tabWriterHeaders() })
  );
}

export async function updateConnectorModels(
  id: string,
  change: UpdateConnectorModelsBody
): Promise<void> {
  await unwrapApi(
    client.api.settings.connectors({ id }).models.patch(change, { headers: tabWriterHeaders() })
  );
}

export function startChatGptOAuth(body: StartChatGptOAuthBody): Promise<StartChatGptOAuthResponse> {
  return unwrapApi(client.api.settings.connectors.chatgpt.oauth.start.post(body));
}

export function getChatGptOAuthStatus(sessionId: string): Promise<ChatGptOAuthStatus> {
  return unwrapApi(client.api.settings.connectors.chatgpt.oauth({ sessionId }).status.get());
}

export function redeemChatGptResetCredit(
  id: string,
  redeemRequestId: string
): Promise<RedeemChatGptResetCreditResponse> {
  return unwrapApi(client.api.settings.connectors({ id }).usage.reset.post({ redeemRequestId }));
}

export function getChatGptUsageStats(id: string): Promise<ChatGptUsageStatsResponse> {
  return unwrapApi(client.api.settings.connectors({ id }).usage.stats.get());
}

export function getChatGptUsageHistory(
  id: string,
  query: { window: ChatGptUsageWindowKey; days: number }
): Promise<ChatGptUsageHistoryResponse> {
  return unwrapApi(client.api.settings.connectors({ id }).usage.history.get({ query }));
}

export async function cancelChatGptOAuth(sessionId: string): Promise<void> {
  await unwrapApi(client.api.settings.connectors.chatgpt.oauth({ sessionId }).cancel.post());
}
