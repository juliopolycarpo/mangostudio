/** The step order of each onboarding path. */

import { describe, expect, it } from 'bun:test';

import { onboardingSteps } from '../../../../src/features/environments/onboarding/steps';

describe('onboardingSteps', () => {
  it('gives the two end states different middles and the same ends', () => {
    const ssh = onboardingSteps('ssh');
    const paired = onboardingSteps('paired');

    expect(ssh).toContain('install');
    expect(ssh).not.toContain('provision');
    // A paired machine has no stored config to install against: its push,
    // consent, pairing and service are one run over a temporary channel.
    expect(paired).toContain('provision');
    expect(paired).not.toContain('install');
    expect(ssh[0]).toBe('reach');
    expect(paired[0]).toBe('reach');
    expect(ssh.at(-1)).toBe('done');
    expect(paired.at(-1)).toBe('done');
  });
});
