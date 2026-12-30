/**
 * The product name of a tool, apart from `format.ts`: the chat feed names tools
 * on the first page, and the rest of that module serves the Environments pages.
 */

import type { CoreMessages } from '@mangostudio/shared/i18n';

/**
 * Resolves a runtime, agent target, or version manager id to its product name.
 * Falls back to the raw id so an id added to the contract before its translation
 * degrades to something readable instead of blank.
 */
export function displayName(t: CoreMessages, id: string): string {
  return (t.environments.names as Record<string, string | undefined>)[id] ?? id;
}

/**
 * Custom names by subject key. Injected rather than imported so these helpers
 * stay React-free; `useToolIdentities` is what feeds it.
 */
export type ToolNameLookup = (subjectKey: string) => string | undefined;
