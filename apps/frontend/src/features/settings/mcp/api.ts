/**
 * MCP server API mutation functions.
 */

import type {
  AddMcpServerBody,
  ApplyMcpPortabilityImportBody,
  DeleteMcpServerResponse,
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
import { revisionedWriteHeaders, tabWriterHeaders } from '@/lib/realtime/writer-id';
import { unwrapApi } from '@/lib/utils';

export function addMcpServer(body: AddMcpServerBody): Promise<McpServer> {
  return unwrapApi(client.api.mcp.servers.post(body, { headers: tabWriterHeaders() }));
}

/** Patches a server. With `revision`, the hub answers 409 when that is no longer the stored one. */
export function updateMcpServer(
  id: string,
  body: UpdateMcpServerBody,
  revision?: string
): Promise<McpServer> {
  return unwrapApi(
    client.api.mcp.servers({ id }).put(body, { headers: revisionedWriteHeaders(revision) })
  );
}

export function deleteMcpServer(id: string): Promise<DeleteMcpServerResponse> {
  return unwrapApi(
    client.api.mcp.servers({ id }).delete(undefined, { headers: tabWriterHeaders() })
  );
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
  return unwrapApi(
    client.api.mcp.servers.portability.import.apply.post(body, { headers: tabWriterHeaders() })
  );
}
