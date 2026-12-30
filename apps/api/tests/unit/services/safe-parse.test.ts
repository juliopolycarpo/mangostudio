import { describe, expect, it } from 'bun:test';

import { safeJsonParse } from '../../../src/lib/safe-parse';

describe('safeJsonParse', () => {
  it('returns an object when the payload is a JSON object', () => {
    expect(safeJsonParse('{"ok":true}')).toEqual({ ok: true });
  });

  it('returns null for non-object JSON payloads', () => {
    expect(safeJsonParse('[1,2,3]')).toBeNull();
  });
});
