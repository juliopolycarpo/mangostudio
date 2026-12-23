/**
 * What the two consent prompts share is covered through each of them, in
 * `disclosure-prompt.test.ts` and `workspace-trust-prompt.test.ts`. What only
 * the factory can get wrong is here.
 */

import { describe, expect, it } from 'bun:test';

import { createConsentPrompt } from '@/features/external-agents/consent-prompt';

describe('createConsentPrompt', () => {
  it('keeps each prompt to its own request, subscribers and answer', async () => {
    const trust = createConsentPrompt<{ readonly path: string }>();
    const notice = createConsentPrompt<{ readonly vendor: string }>();
    const seenByNotice: unknown[] = [];
    const leaveTrust = trust.subscribe(() => undefined);
    const leaveNotice = notice.subscribe((pending) => seenByNotice.push(pending));

    const trustAnswer = trust.prompt({ path: '/srv/projects/mango' });
    expect(seenByNotice).toEqual([null]);

    const noticeAnswer = notice.prompt({ vendor: 'codex' });
    notice.settle(false);
    expect(await noticeAnswer).toBe(false);

    trust.settle(true);
    expect(await trustAnswer).toBe(true);
    leaveTrust();
    leaveNotice();
  });

  it('ignores an answer when nothing is waiting', () => {
    const trust = createConsentPrompt<{ readonly path: string }>();
    const seen: unknown[] = [];
    const leave = trust.subscribe((pending) => seen.push(pending));

    trust.settle(true);

    expect(seen).toEqual([null]);
    leave();
  });
});
