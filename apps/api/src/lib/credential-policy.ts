// Not `tokens`: `max_tokens` is a number people want to see.
const CREDENTIAL_KEY_PATTERN =
  /(?:^|[_-])(api[_-]?keys?|auth|authorization|credentials?|passwords?|passwd|pat|private[_-]?keys?|secrets?|token)(?:$|[_-])/i;

/** Written without a separator, as in `PGPASSWORD`, or shortened. Not `PWD`, which is a directory. */
const CREDENTIAL_NAME_ENDING_PATTERN =
  /(?:password|passwd|passphrase|secret|token|apikey)$|[_-](?:pass|pwd)$|^(?:pass|sshpass)$/i;

/** Searched for anywhere, because a hook or a script carries a whole command line. */
const CREDENTIAL_VALUE_PATTERNS = [
  /\bbearer\s+[^\s"'`]+/i,
  /^basic\s+\S+/i,
  // Inside a text it has to look like Base64: "the basic setup" is not a credential.
  /\b[Bb]asic\s+(?=\S*[\dA-Z=])[A-Za-z\d+/]{8,}={0,2}/,
  /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----/,
];

/** Conservative credential classifier shared by every secret-free projection. */
export function looksCredentialShaped(name: string, value: string): boolean {
  if (CREDENTIAL_KEY_PATTERN.test(name) || CREDENTIAL_NAME_ENDING_PATTERN.test(name)) return true;
  if (CREDENTIAL_VALUE_PATTERNS.some((pattern) => pattern.test(value))) return true;
  return URL.canParse(value) && new URL(value).password.length > 0;
}

/**
 * The text with every URL in it cut before its query, and without its user and
 * password. For error messages: an HTTP client names the whole URL it could not reach.
 *
 * @example
 * withoutUrlSecrets('cannot reach https://ada:pw@mcp.test/sse?key=x'); // 'cannot reach https://mcp.test/sse'
 */
export function withoutUrlSecrets(text: string): string {
  return text.replace(
    /([a-z\d+.-]:\/\/)(?:[^\s/?#"'<>]*@)?([^\s?#"<>]*)([?#][^\s"<>]*)?/gi,
    (_url, scheme: string, address: string, secrets = '') =>
      `${scheme}${address}${closingPunctuation(secrets)}`
  );
}

/**
 * The end of a URL that belongs to the sentence around it, as in `(https://x.test?k=v),`.
 * A URL may have parentheses and apostrophes itself, so they do not end it.
 */
function closingPunctuation(text: string): string {
  let start = text.length;
  while (start > 0 && ")',.;:".includes(text.charAt(start - 1))) start -= 1;
  return text.slice(start);
}
