/**
 * The onboarding flow's shape.
 *
 * There are no wizard tables and no session rows. The environment row is the
 * only thing the flow leaves behind, and every step is idempotent upstream — a
 * digest-gated push, a re-runnable `setup`, a converging `service install`. So
 * abandoning the flow leaves a valid, partly configured environment that its
 * card's normal actions can finish, never a wedged intermediate.
 */

/**
 * How the hub will reach this machine once onboarding is done. The one real
 * decision in the flow: everything else follows from it.
 */
export type OnboardingEndState =
  /** The hub dials over ssh each time. Simple, nothing to supervise. */
  | 'ssh'
  /** The machine dials the hub, so it survives the hub changing networks. */
  | 'paired';

export type OnboardingStepId =
  'reach' | 'end-state' | 'install' | 'permissions' | 'provision' | 'tools' | 'library' | 'done';

/**
 * The two paths differ in the middle, and pretending otherwise would be a lie
 * the progress rail tells. An ssh environment installs and consents as two
 * separate hub actions against a stored config; a paired one has no stored
 * config to act against, so its provisioning is a single run over a channel
 * that exists only for the length of it.
 */
const SSH_STEPS: readonly OnboardingStepId[] = [
  'reach',
  'end-state',
  'install',
  'permissions',
  'tools',
  'library',
  'done',
];

const PAIRED_STEPS: readonly OnboardingStepId[] = [
  'reach',
  'end-state',
  'permissions',
  'provision',
  'tools',
  'library',
  'done',
];

export function onboardingSteps(endState: OnboardingEndState): readonly OnboardingStepId[] {
  return endState === 'paired' ? PAIRED_STEPS : SSH_STEPS;
}
