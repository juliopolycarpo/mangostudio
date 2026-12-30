/**
 * The English `settings` namespace, none of which is in the entry chunk. Import
 * this from a component that lives behind a lazy chunk (the settings pages, the
 * command palette's results) and pass it to `useI18n`: `useI18n(settingsMessages)`.
 * Keep it out of anything the first paint reaches, or the strings ride in the
 * entry again (`tests/unit/i18n-feature-namespaces.test.ts`).
 */
export { messages as settingsMessages } from '@mangostudio/shared/i18n/en-settings';
