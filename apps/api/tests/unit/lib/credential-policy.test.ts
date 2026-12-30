import { describe, expect, it } from 'bun:test';

import { looksCredentialShaped, withoutUrlSecrets } from '../../../src/lib/credential-policy';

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
    [
      'cannot reach url (http://127.0.0.1:9/p(a)/mcp?key=PRIVATE), when asked',
      'cannot reach url (http://127.0.0.1:9/p(a)/mcp), when asked',
    ],
    ['url (https://mcp.test/sse?key=a(b)PRIVATE)', 'url (https://mcp.test/sse)'],
    ["url 'https://mcp.test/it's?key=PRIVATE'.", "url 'https://mcp.test/it's'."],
    ['see https://mcp.test/p(a) for more', 'see https://mcp.test/p(a) for more'],
    ['connection refused (os error 111)', 'connection refused (os error 111)'],
  ])('turns %j into %j', (text, expected) => {
    expect(withoutUrlSecrets(text)).toBe(expected);
  });

  it.each(['a.', 'a://', 'a://b?)', 'a://b@'])(
    'reads %j repeated to 200,000 characters within five seconds',
    (piece) => {
      const text = piece.repeat(Math.ceil(200_000 / piece.length));
      const started = performance.now();

      withoutUrlSecrets(text);

      expect(performance.now() - started).toBeLessThan(5_000);
    }
  );
});

describe('looksCredentialShaped', () => {
  it.each([
    ['PGPASSWORD', true],
    ['MYSQL_PWD', true],
    ['SSHPASS', true],
    ['DB_PASS', true],
    ['GITHUBTOKEN', true],
    ['PWD', false],
    ['OLDPWD', false],
    ['PGPASSFILE', false],
    ['MAX_TOKENS', false],
    ['COMPASS', false],
  ])('says of the variable %s: %p', (name, expected) => {
    expect(looksCredentialShaped(name, 'value')).toBe(expected);
  });
});
