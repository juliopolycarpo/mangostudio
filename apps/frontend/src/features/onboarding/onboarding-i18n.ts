/**
 * The English `onboarding` namespace, none of which is in the entry chunk. Import
 * this from a component that lives behind a lazy chunk (the setup flow, the setup
 * card on the general settings page) and pass it to `useI18n`:
 * `useI18n(onboardingMessages)`. Keep it out of anything the first paint reaches, or
 * the strings ride in the entry again (`tests/unit/i18n-feature-namespaces.test.ts`).
 */
export { messages as onboardingMessages } from '@mangostudio/shared/i18n/en-onboarding';
