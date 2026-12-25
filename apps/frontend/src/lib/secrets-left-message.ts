import type { StoredSecretsLeft } from '@mangostudio/shared/secrets';

import { formatMessage } from '@/lib/i18n-format';

/**
 * What to tell a person whose removal left credentials behind: that they may still be
 * stored, where, and under which names.
 *
 * @example secretsLeftMessage(left, t.settings.secretsLeft)
 */
export function secretsLeftMessage(
  left: StoredSecretsLeft,
  messages: Readonly<Record<StoredSecretsLeft['place'], string>>
): string {
  return formatMessage(messages[left.place], { entries: left.entries.join(', ') });
}
