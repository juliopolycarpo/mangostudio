/**
 * MCP server API mutation functions.
 */

import type {
  AddMcpServerBody,
  ApplyMcpPortabilityImportBody,
  ExportMcpServersBody,
  ExportMcpServersResponse,
  GetMcpPromptBody,
  GetMcpPromptResponse,
  McpPortabilityApplyResponse,
  McpPortabilityPreviewResponse,
  McpServer,
  PreviewMcpPortabilityImportBody,
  ReadMcpResourceBody,
  ReadMcpResourceResponse,
  TestMcpServerResponse,
  UpdateMcpServerBody,
} from '@mangostudio/shared/mcp';

import { client } from '@/lib/api-client';
import { unwrapApi } from '@/lib/utils';

export function addMcpServer(body: AddMcpServerBody): Promise<McpServer> {
  return unwrapApi(client.api.mcp.servers.post(body));
}

export function updateMcpServer(id: string, body: UpdateMcpServerBody): Promise<McpServer> {
  return unwrapApi(client.api.mcp.servers({ id }).put(body));
}

export async function deleteMcpServer(id: string): Promise<void> {
  await unwrapApi(client.api.mcp.servers({ id }).delete());
}

export function testMcpServer(id: string): Promise<TestMcpServerResponse> {
  return unwrapApi(client.api.mcp.servers({ id }).test.post());
}

export function readMcpResource(
  id: string,
  body: ReadMcpResourceBody
): Promise<ReadMcpResourceResponse> {
  return unwrapApi(client.api.mcp.servers({ id }).resources.read.post(body));
}

export function getMcpPrompt(id: string, body: GetMcpPromptBody): Promise<GetMcpPromptResponse> {
  return unwrapApi(client.api.mcp.servers({ id }).prompts.resolve.post(body));
}

export function exportPortableMcpServers(
  body: ExportMcpServersBody
): Promise<ExportMcpServersResponse> {
  return unwrapApi(client.api.mcp.servers.portability.export.post(body));
}

export function previewPortableMcpImport(
  body: PreviewMcpPortabilityImportBody
): Promise<McpPortabilityPreviewResponse> {
  return unwrapApi(client.api.mcp.servers.portability.import.preview.post(body));
}

export function applyPortableMcpImport(
  body: ApplyMcpPortabilityImportBody
): Promise<McpPortabilityApplyResponse> {
  return unwrapApi(client.api.mcp.servers.portability.import.apply.post(body));
}
