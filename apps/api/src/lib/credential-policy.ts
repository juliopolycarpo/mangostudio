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
