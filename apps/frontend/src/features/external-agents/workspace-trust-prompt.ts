/** The bridge between a send refused for workspace trust and the trust dialog. */

import { createConsentPrompt } from './consent-prompt';

export interface ExternalWorkspaceTrustRequest {
  readonly chatId: string;
  /** The canonical directory the vendor will read, as the server spelled it. */
  readonly workspacePath: string;
  /**
   * The rest of the scope the grant would cover, as the refusal disclosed it.
   *
   * The dialog prints the path, but the grant is keyed on the vendor and the
   * machine too. Carrying them means the answer can be checked against the
   * question that was asked rather than against whatever the chat says by the
   * time the user clicks.
   */
  readonly targetId: string;
  readonly environmentId: string;
}

export const {
  prompt: promptExternalWorkspaceTrust,
  subscribe: onExternalWorkspaceTrustPrompt,
  settle: settleExternalWorkspaceTrust,
} = createConsentPrompt<ExternalWorkspaceTrustRequest>();
