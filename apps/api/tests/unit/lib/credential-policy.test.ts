import { describe, expect, it } from 'bun:test';

import { withoutUrlSecrets } from '../../../src/lib/credential-policy';

describe('withoutUrlSecrets', () => {
  it.each([
    [
      'error sending request for url (https://ada:PRIVATE@mcp.test/sse?key=PRIVATE)',
      'error sending request for url (https://mcp.test/sse)',
    ],
    ['URL "htp://mcp.test/?key=PRIVATE" is not valid', 'URL "htp://mcp.test/" is not valid'],
    [
      'https://a.test/x#PRIVATE then https://b.test?k=PRIVATE',
      'https://a.test/x then https://b.test',
    ],
    ['is it https://mcp.test/v1? yes', 'is it https://mcp.test/v1 yes'],
    ['connection refused (os error 111)', 'connection refused (os error 111)'],
  ])('turns %j into %j', (text, expected) => {
    expect(withoutUrlSecrets(text)).toBe(expected);
  });
});
