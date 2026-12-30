import { withoutUrlSecrets } from '../../../lib/credential-policy';
import { withoutKeys } from '../../../lib/without-keys';
import { GitCliError } from './git-cli';

/** Keys first: they include a URL password with a "?" in it, which would look like a query. */
const withoutSecrets = (text: string): string => withoutUrlSecrets(withoutKeys(text));

/**
 * What the server log keeps of a failed Git operation, without the keys and URL logins that
 * Git and its hooks print: the command and its stderr, or the stack of any other error.
 *
 * @example
 * console.error('[git] command failed', gitFailureForLog(error));
 */
export function gitFailureForLog(error: unknown): Record<string, unknown> {
  if (error instanceof GitCliError) {
    return {
      args: error.args.map(withoutSecrets),
      exitCode: error.exitCode,
      stderr: withoutSecrets(error.stderr),
    };
  }
  const text = error instanceof Error ? (error.stack ?? String(error)) : String(error);
  return { error: withoutSecrets(text) };
}
