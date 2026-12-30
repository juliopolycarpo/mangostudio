import { describe, expect, it } from 'bun:test';

import { vendorErrorText } from '../../../src/lib/vendor-error-text';

const google = (message: string) =>
  JSON.stringify({ error: { code: 400, message, status: 'INVALID_ARGUMENT' } });

describe('vendorErrorText', () => {
  it.each([
    ['one answer', google('Prompt was blocked.'), 'Prompt was blocked.'],
    ['an answer inside an answer', google(google('Too many requests.')), 'Too many requests.'],
    ['a status before it', `429 ${google('Slow down.')}`, '429 Slow down.'],
    ['plain text', 'connect ECONNREFUSED 127.0.0.1:11434', 'connect ECONNREFUSED 127.0.0.1:11434'],
    ['other JSON', '{"detail":"no"}', '{"detail":"no"}'],
    ['an answer without a sentence', google(' '), google(' ')],
    ['a brace in a sentence', 'Unexpected token { in body', 'Unexpected token { in body'],
    ['null', '{"error":null}', '{"error":null}'],
  ])('reads %s', (_name, text, expected) => {
    expect(vendorErrorText(text)).toBe(expected);
  });

  it('replaces a key that the sentence quotes', () => {
    expect(vendorErrorText(google('Incorrect API key: sk-proj-ab12****wxyz.'))).toBe(
      'Incorrect API key: [key].'
    );
  });
});
