import { describe, expect, it } from 'bun:test';

import {
  capMcpResultText,
  MCP_RESULT_MAX_BYTES,
  MCP_RESULT_TRUNCATION_MARKER,
} from '../../../src/mcp/content-mapping';

describe('capMcpResultText', () => {
  it('passes text at the cap through untouched', () => {
    const text = 'a'.repeat(MCP_RESULT_MAX_BYTES);
    expect(capMcpResultText(text)).toBe(text);
  });

  it('caps oversized text and appends the truncation marker', () => {
    const capped = capMcpResultText('a'.repeat(MCP_RESULT_MAX_BYTES + 1));

    expect(capped).toBe('a'.repeat(MCP_RESULT_MAX_BYTES) + MCP_RESULT_TRUNCATION_MARKER);
  });

  it('never cuts through a multi-byte character', () => {
    // Prefix ASCII so an odd byte budget forces a mid-character cut on é (2 bytes).
    const capped = capMcpResultText(`a${'é'.repeat(MCP_RESULT_MAX_BYTES)}`);

    expect(capped.endsWith(MCP_RESULT_TRUNCATION_MARKER)).toBe(true);
    expect(capped).not.toContain('�');
  });
});
