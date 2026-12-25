// Not `tokens`: `max_tokens` is a number people want to see.
const CREDENTIAL_KEY_PATTERN =
  /(?:^|[_-])(api[_-]?keys?|auth|authorization|credentials?|passwords?|passwd|pat|private[_-]?keys?|secrets?|token)(?:$|[_-])/i;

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
  if (CREDENTIAL_KEY_PATTERN.test(name)) return true;
  if (CREDENTIAL_VALUE_PATTERNS.some((pattern) => pattern.test(value))) return true;
  try {
    const parsed = new URL(value);
    return parsed.password.length > 0;
  } catch {
    return false;
  }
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
    /\b([a-z][a-z\d+.-]*:\/\/)(?:[^\s/?#"'<>]*@)?([^\s?#"'<>()]*)[?#]?[^\s"'<>()]*/gi,
    '$1$2'
  );
}
