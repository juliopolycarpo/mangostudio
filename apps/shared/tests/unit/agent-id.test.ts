import { describe, expect, it } from 'bun:test';

import { isAgentId, isBuiltInAgentId, isUserAgentId } from '../../src/agents';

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

describe('isUserAgentId', () => {
  it.each(['user:reviewer', 'user:code-review-2'])('accepts %p', (id) => {
    expect(isUserAgentId(id)).toBe(true);
  });

  it.each(['default', 'explore', '', 'user:', 'user:Reviewer', 'user:a--b', 'user:../x'])(
    'refuses %p',
    (id) => {
      expect(isUserAgentId(id)).toBe(false);
    }
  );
});

describe('isBuiltInAgentId', () => {
  it.each(['default', 'explore'])('accepts %p', (id) => {
    expect(isBuiltInAgentId(id)).toBe(true);
  });

  it.each(['', 'chat', 'Default', 'user:reviewer'])('refuses %p', (id) => {
    expect(isBuiltInAgentId(id)).toBe(false);
  });
});
