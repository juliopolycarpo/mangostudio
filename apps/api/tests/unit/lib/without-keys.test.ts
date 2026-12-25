import { describe, expect, it } from 'bun:test';

import { withoutKeys } from '../../../src/lib/without-keys';

describe('withoutKeys', () => {
  it.each([
    ['Incorrect API key provided: sk-proj-ab12****wxyz.', 'Incorrect API key provided: [key].'],
    ['API key AIzaSyD-0123456789 not valid', 'API key [key] not valid'],
    ['token ghp_0123456789abcdef was refused', 'token [key] was refused'],
    ['token github_pat_11AB_0123cdef was refused', 'token [key] was refused'],
    ['sent Authorization: Bearer abcdef0123456789abcdef', 'sent Authorization: [key]'],
    [
      'proxy https://user:pass@example.com:8080 failed',
      'proxy https://[key]@example.com:8080 failed',
    ],
    ['proxy https://user:p@ss@example.com failed', 'proxy https://[key]@example.com failed'],
  ])('replaces the key in %p', (text, expected) => {
    expect(withoutKeys(text)).toBe(expected);
  });

  it.each([
    '429 Rate limit reached for gpt-5.2: limit 3, used 3. Try again in 20s.',
    'Quota exceeded. See https://platform.openai.com/account/billing.',
    'connect ECONNREFUSED 127.0.0.1:11434',
    'no answer from http://litellm:4000/v1, contact admin@example.com',
    'The risk-assessment task-runner is overloaded',
  ])('keeps %p as it is', (text) => {
    expect(withoutKeys(text)).toBe(text);
  });
});
