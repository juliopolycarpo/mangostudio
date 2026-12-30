/**
 * The bridge between a refused send and the third-party notice.
 *
 * The selector already shows this notice before a chat is pointed at a vendor,
 * so reaching here means the acknowledgement stopped being valid *after* that:
 * it was withdrawn from settings, or the vendor gained a capability that staled
 * it.
 */

import type { ExternalAgentTargetId } from '@mangostudio/shared/external-agents';

import { createConsentPrompt } from './consent-prompt';

export interface ExternalDisclosureRequest {
  /**
   * Both fields, as the refusal disclosed them.
   *
   * The acknowledgement is stored per vendor *and* per machine, and the server
   * derives what is being acknowledged from the descriptor for this
   * environment. Carrying the environment means the answer is recorded against
   * the question that was asked rather than against whatever the app's current
   * environment happens to be by the time the user clicks.
   */
  readonly targetId: ExternalAgentTargetId;
  readonly environmentId: string;
}

export const {
  prompt: promptExternalDisclosure,
  subscribe: onExternalDisclosurePrompt,
  settle: settleExternalDisclosure,
} = createConsentPrompt<ExternalDisclosureRequest>();
