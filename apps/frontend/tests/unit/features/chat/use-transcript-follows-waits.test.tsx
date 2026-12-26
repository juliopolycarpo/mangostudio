/**
 * A page that does not stream a reply reads the transcript when the reply starts
 * or stops waiting for the person, and at no other time.
 */

import { describe, expect, it } from 'bun:test';

import { useMessagesQuery, useTranscriptFollowsWaits } from '../../../../src/features/chat/queries';
import { renderHook, waitFor } from '../../../support/harness/render';
import { installFetchScenario } from '../../../support/mocks/create-fetch-scenario';

const scenario = installFetchScenario();
const PATH = '/api/chats/chat-a/messages?limit=50&order=desc';

const reads = () =>
  scenario.fetchMock.mock.calls.filter(([input]) =>
    String(input instanceof Request ? input.url : input).includes('/messages?')
  ).length;

function hubHasTranscript() {
  scenario.respondWithJson('GET', PATH, { body: { messages: [], nextCursor: null } });
}

async function follow(isStreamedHere: boolean) {
  hubHasTranscript();
  const rendered = renderHook(
    ({ isWaiting }: { isWaiting: boolean }) => {
      useTranscriptFollowsWaits('chat-a', isWaiting, isStreamedHere);
      return useMessagesQuery('chat-a').isSuccess;
    },
    { initialProps: { isWaiting: false } }
  );
  await waitFor(() => expect(rendered.result.current).toBe(true));
  return rendered;
}

async function expectReads(count: number, when: string) {
  await waitFor(() =>
    expect(reads(), `expected transcript reads ${when}: ${count} | received: ${reads()}`).toBe(
      count
    )
  );
}

describe('useTranscriptFollowsWaits', () => {
  it('reads the transcript when a wait begins and again when it ends', async () => {
    const { rerender } = await follow(false);
    await expectReads(1, 'on opening');

    rerender({ isWaiting: true });
    await expectReads(2, 'once the turn waits');

    rerender({ isWaiting: true });
    await expectReads(2, 'while the same wait goes on');

    rerender({ isWaiting: false });
    await expectReads(3, 'once the wait ends');
  });

  it('leaves a transcript this page streams alone', async () => {
    const { rerender } = await follow(true);

    rerender({ isWaiting: true });
    rerender({ isWaiting: false });

    await expectReads(1, 'for a streamed reply');
  });
});
