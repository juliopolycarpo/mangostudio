/**
 * A key by its shape, some characters of which the vendor may have starred. A key of
 * an unknown format is not recognized.
 */
const KEY =
  /\b(?:(?:sk|pk|rk|gsk|xai)-|AIza|gh[oprsu]_|github_pat_)[\w*.-]{3,}[\w*]|\bBearer\s+[\w*.~+/=-]{16,}/g;

/**
 * The name and password in a URL such as `https://user:pass@proxy.example`, up to the
 * last `@`: curl and Git accept a password that holds one.
 */
const URL_LOGIN = /(?<=\b[a-z][a-z\d+.-]*:\/\/)[^\s/"'<>]+(?=@)/gi;

/**
 * Replaces the API keys and URL logins that a vendor or gateway quotes in its error,
 * which the transcript stores and the client shows. The rest stays, addresses too:
 * "connect ECONNREFUSED 127.0.0.1:11434" is what tells somebody that their local model
 * server is down.
 *
 * @example
 * withoutKeys('Incorrect API key: sk-proj-ab12****wxyz.'); // 'Incorrect API key: [key].'
 */
export function withoutKeys(text: string): string {
  return text.replace(KEY, '[key]').replace(URL_LOGIN, '[key]');
}
