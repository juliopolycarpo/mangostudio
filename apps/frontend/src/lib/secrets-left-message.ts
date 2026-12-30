import type { StoredSecretsLeft } from '@mangostudio/shared/secrets';

import { formatMessage } from '@/lib/i18n-format';

/** `unconfirmed` is missing for entries that always have a credential. */
type SecretsLeftMessages = Readonly<Record<StoredSecretsLeft['place'], string>> & {
  readonly unconfirmed?: string;
};

/**
 * What to tell a person whose removal left credentials behind: that they may still be
 * stored, where, and under which names. When nobody knows whether there were any, the text
 * says that instead.
 *
 * @example secretsLeftMessage(left, t.settings.secretsLeft)
 */
export function secretsLeftMessage(left: StoredSecretsLeft, messages: SecretsLeftMessages): string {
  const message = (left.unconfirmed && messages.unconfirmed) || messages[left.place];
  return formatMessage(message, { entries: left.entries.join(', ') });
}

/** The toast to show it in: nothing went wrong when there may have been no credential. */
export function secretsLeftTone(left: StoredSecretsLeft): 'error' | 'info' {
  return left.unconfirmed ? 'info' : 'error';
}
