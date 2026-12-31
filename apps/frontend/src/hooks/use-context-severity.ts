import { type ContextSeverity, getContextSeverity } from '@mangostudio/shared/chat';
import { use } from 'react';

import { AppContext } from '@/lib/app-context';

/**
 * The band of a context ratio under the user's thresholds, the ones the chat's
 * warning banner reads. Outside the signed-in app there are no settings, and
 * the defaults apply.
 */
export function useContextSeverity(ratio: number): ContextSeverity {
  return getContextSeverity(ratio, use(AppContext)?.settings.contextSettings);
}
