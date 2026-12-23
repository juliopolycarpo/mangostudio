import { describe, expect, it } from 'bun:test';

import { EXTERNAL_AGENT_TARGET_IDS } from '@mangostudio/shared/external-agents';

import {
  EXTERNAL_AGENT_PRODUCT_DESCRIPTORS,
  productDescriptorFor,
} from '../../../../src/modules/external-agents/domain/adapter-descriptors';

describe('external agent product descriptors', () => {
  it('covers every hosted target exactly once', () => {
    const declared = EXTERNAL_AGENT_PRODUCT_DESCRIPTORS.map((descriptor) => descriptor.targetId);

    expect([...declared].sort()).toEqual([...EXTERNAL_AGENT_TARGET_IDS].sort());
    expect(new Set(declared).size).toBe(declared.length);
    for (const targetId of EXTERNAL_AGENT_TARGET_IDS) {
      expect(productDescriptorFor(targetId)).toBeDefined();
    }
  });

  it('orders the selector the way the adapters are being built', () => {
    expect(EXTERNAL_AGENT_PRODUCT_DESCRIPTORS.map((descriptor) => descriptor.targetId)).toEqual([
      'codex',
      'cursor',
      'claude',
      'antigravity',
    ]);
  });

  it('carries the sign-in command each CLI actually accepts', () => {
    expect(productDescriptorFor('codex')?.loginCommand).toBe('codex login');
    expect(productDescriptorFor('cursor')?.loginCommand).toBe('cursor-agent login');
    expect(productDescriptorFor('claude')?.loginCommand).toBe('claude auth login');
    expect(productDescriptorFor('antigravity')?.loginCommand).toBe('agy acp --login');
  });
});
