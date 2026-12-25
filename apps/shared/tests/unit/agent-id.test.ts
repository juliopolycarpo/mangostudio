import { describe, expect, it } from 'bun:test';

import { isAgentId } from '../../src/agents';

describe('isAgentId', () => {
  it.each(['default', 'explore', 'user:reviewer', 'user:code-review-2'])('accepts %p', (id) => {
    expect(isAgentId(id)).toBe(true);
  });

  it.each(['', 'other', 'user:', 'user:Reviewer', 'user:a--b', 'user:../x', undefined, 7])(
    'refuses %p',
    (id) => {
      expect(isAgentId(id)).toBe(false);
    }
  );
});
