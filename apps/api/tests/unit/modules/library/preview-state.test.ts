import { describe, expect, it } from 'bun:test';

import { placementKey } from '../../../../src/modules/library/application/preview-state';

describe('placementKey', () => {
  it('separates the same location on two machines and two locations on one', () => {
    const keys = [
      placementKey('local', 'claude-skills'),
      placementKey('box', 'claude-skills'),
      placementKey('box', 'codex-skills'),
    ];

    expect(new Set(keys).size).toBe(3);
    expect(placementKey('box', 'codex-skills')).toBe(keys[2] as string);
  });
});
