/**
 * Unit tests for the thinking-segment tracking logic in useTextGeneration.
 * Verifies that multiple thinking blocks are built correctly during SSE streaming.
 */

import { afterEach, beforeEach, describe, expect, it, jest, mock, spyOn } from 'bun:test';

import { en } from '@mangostudio/shared/i18n';
import type { MessagePart } from '@mangostudio/shared/types';
import { useQueryClient } from '@tanstack/react-query';

import {
  getComposerDraft,
  setComposerDraft,
} from '../../../src/features/chat/lib/composer-draft-store';
import {
  DEFAULT_CHAT_TITLE_SETTINGS,
  DEFAULT_CONTEXT_SETTINGS,
} from '../../../src/hooks/use-global-settings';
import { ExternalRefusalError } from '../../../src/lib/external-refusal-error';
import { ApiError } from '../../../src/lib/utils';
import type { respondTextStream } from '../../../src/services/generation-service';
import { act, renderHook, screen, waitFor } from '../../support/harness/render';

// No Bun equivalent for `vi.mocked` — the `jest.fn()` handles created here are
// what the factories below hand back, so keep them instead.
const mockStream = jest.fn();
const mockReviewStream = jest.fn();
const mockCancelInterruptedTurn = jest.fn();
const mockDismissInterruptedTurn = jest.fn();
const mockGenerateChatTitle = jest.fn();
const mockInvalidateGitState = jest.fn().mockResolvedValue(undefined);

void mock.module('../../../src/services/generation-service', () => ({
  respondTextStream: mockStream,
  startExternalReviewStream: mockReviewStream,
  cancelInterruptedTurn: mockCancelInterruptedTurn,
  dismissInterruptedTurn: mockDismissInterruptedTurn,
}));

void mock.module('../../../src/features/chat/services/chat-title', () => ({
  generateChatTitleSuggestion: mockGenerateChatTitle,
}));

void mock.module('../../../src/features/chat/services/context-compaction', () => ({
  compactChat: jest.fn(),
  summarizeToNewChat: jest.fn(),
}));

void mock.module('../../../src/features/chat/queries', () => ({
  messageKeys: { list: (id: string) => ['messages', id] },
  chatKeys: { lists: () => ['chats', 'list'] },
}));

void mock.module('../../../src/features/workspace/hooks/use-git-state', () => ({
  invalidateGitState: mockInvalidateGitState,
}));

/**
 * Stands in for the realtime socket: records the latest handler per
 * `(topic, concern)` and lets a test deliver a signal the way the server's
 * chats publish would.
 */
class FakeRealtimeInvalidations {
  private readonly handlers = new Map<string, (signal: { type: string }) => void | Promise<void>>();

  register(
    topic: string | null,
    concern: string,
    onSignal: (signal: { type: string }) => void | Promise<void>
  ): void {
    if (topic === null) return;
    this.handlers.set(`${topic}\0${concern}`, onSignal);
  }

  async emit(topic: string): Promise<void> {
    for (const [key, handler] of this.handlers) {
      if (key.startsWith(`${topic}\0`)) await handler({ type: 'invalidate' });
    }
  }

  reset(): void {
    this.handlers.clear();
  }
}

const fakeRealtime = new FakeRealtimeInvalidations();

void mock.module('../../../src/lib/realtime/use-realtime-invalidation', () => ({
  useRealtimeInvalidation: (
    topic: string | null,
    concern: string,
    onSignal: (signal: { type: string }) => void | Promise<void>
  ) => {
    fakeRealtime.register(topic, concern, onSignal);
  },
}));

// Static imports are evaluated before any statement above runs, so the hook
// has to come in afterwards or it binds the real services.
const { useTextGeneration } =
  await import('../../../src/features/generation/hooks/use-text-generation');

/**
 * Builds a fake respondTextStream implementation that delivers a sequence of
 * StreamChunk objects and then resolves.
 */
function makeStreamFn(chunks: Parameters<Parameters<typeof respondTextStream>[1]>[0][]) {
  return (_req: unknown, onChunk: (chunk: (typeof chunks)[0]) => void, _signal?: AbortSignal) => {
    for (const chunk of chunks) {
      onChunk(chunk);
    }
    return Promise.resolve();
  };
}

function createAbortError() {
  const error = new Error('The operation was aborted.');
  error.name = 'AbortError';
  return error;
}

function makeAbortableStreamFn(chunks: Parameters<Parameters<typeof respondTextStream>[1]>[0][]) {
  return (_req: unknown, onChunk: (chunk: (typeof chunks)[0]) => void, signal?: AbortSignal) => {
    for (const chunk of chunks) {
      onChunk(chunk);
    }

    return new Promise<void>((resolve, reject) => {
      if (!signal) {
        resolve();
        return;
      }
      if (signal.aborted) {
        reject(createAbortError());
        return;
      }

      const handleAbort = () => {
        signal.removeEventListener('abort', handleAbort);
        reject(createAbortError());
      };

      signal.addEventListener('abort', handleAbort, { once: true });
    });
  };
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });

  return { promise, resolve };
}

type TextGenerationProps = Parameters<typeof useTextGeneration>[0];

function makeProps(overrides: Partial<TextGenerationProps> = {}) {
  const updateOptimisticMessage = jest.fn();
  const appendOptimisticMessages = jest.fn();
  const removeOptimisticMessages = jest.fn();
  return {
    chats: {
      currentChatId: 'chat-1',
      currentChat: { id: 'chat-1', title: 'Existing chat', createdAt: 1, updatedAt: 1 },
      createChat: jest.fn().mockResolvedValue({ id: 'chat-new' }),
      updateChat: jest.fn().mockResolvedValue(undefined),
      loadChats: jest.fn().mockResolvedValue(undefined),
    } as unknown as TextGenerationProps['chats'],
    getActiveModel: () => 'test-model',
    optimistic: {
      appendOptimisticMessages,
      updateOptimisticMessage,
      removeOptimisticMessages,
    } as unknown as TextGenerationProps['optimistic'],
    thinkingEnabled: true,
    reasoningEffort: 'medium' as const,
    contextSettings: DEFAULT_CONTEXT_SETTINGS,
    chatTitleSettings: DEFAULT_CHAT_TITLE_SETTINGS,
    currentChatId: 'chat-1',
    getAgentSelection: () => ({ agentId: 'default' }),
    ...overrides,
    // Kept alongside the cast-to-unknown `optimistic` above so assertions can
    // read `.mock.calls` — `jest.mocked` has no Bun equivalent to regain that
    // typing.
    updateOptimisticMessage,
    appendOptimisticMessages,
    removeOptimisticMessages,
  };
}

describe('useTextGeneration — thinking segment tracking', () => {
  beforeEach(() => {
    mockStream.mockReset();
    mockGenerateChatTitle.mockReset();
  });

  it('thinking_start creates a new thinking part in the parts array', async () => {
    const props = makeProps();
    mockStream.mockImplementation(
      makeStreamFn([
        { type: 'thinking_start', done: false },
        { type: 'thinking', text: 'initial thought', done: false },
        { type: 'done', done: true, generationTime: '1.0s' },
      ])
    );

    const { result } = renderHook(() => useTextGeneration(props));

    await act(async () => {
      await result.current.handleRespond('test prompt');
    });

    await waitFor(() => expect(result.current.isGenerating).toBe(false));

    // Find the call where a thinking part was added (thinking_start + first thinking delta)
    const calls = props.updateOptimisticMessage.mock.calls as Array<
      [string, string, Partial<{ parts: MessagePart[] }>]
    >;

    const thinkingCall = calls.find(([, , update]) =>
      update.parts?.some((p: MessagePart) => p.type === 'thinking' && p.text === 'initial thought')
    );

    expect(thinkingCall).toBeDefined();
    if (!thinkingCall) throw new Error('expected a thinking call update');
    const thinkingParts = (thinkingCall[2].parts ?? []).filter((p) => p.type === 'thinking');
    expect(thinkingParts).toHaveLength(1);
  });

  it('thinking deltas append to the current segment (no thinking_start — legacy)', async () => {
    const props = makeProps();
    mockStream.mockImplementation(
      makeStreamFn([
        { type: 'thinking', text: 'part1 ', done: false },
        { type: 'thinking', text: 'part2', done: false },
        { type: 'done', done: true, generationTime: '1.0s' },
      ])
    );

    const { result } = renderHook(() => useTextGeneration(props));

    await act(async () => {
      await result.current.handleRespond('test prompt');
    });

    await waitFor(() => expect(result.current.isGenerating).toBe(false));

    const calls = props.updateOptimisticMessage.mock.calls as Array<
      [string, string, Partial<{ parts: MessagePart[] }>]
    >;

    // The last substantive parts update before done should have one thinking segment
    const lastPartsCall = [...calls]
      .reverse()
      .find(([, , update]) => update.parts !== undefined && !('generationTime' in update));

    expect(lastPartsCall).toBeDefined();
    if (!lastPartsCall) throw new Error('expected a parts update call');
    const thinkingParts = (lastPartsCall[2].parts ?? []).filter((p) => p.type === 'thinking');
    expect(thinkingParts).toHaveLength(1);
    expect(thinkingParts[0].text).toBe('part1 part2');
  });

  it('tool_call_started resets segment so next thinking_start creates a second ThinkingBlock', async () => {
    const props = makeProps();
    mockStream.mockImplementation(
      makeStreamFn([
        { type: 'thinking_start', done: false },
        { type: 'thinking', text: 'before tool', done: false },
        { type: 'tool_call_started', callId: 'c1', name: 'search', done: false },
        { type: 'tool_call_completed', callId: 'c1', name: 'search', arguments: '{}', done: false },
        {
          type: 'tool_result',
          callId: 'c1',
          result: {},
          isError: false,
          done: false,
        },
        { type: 'thinking_start', done: false },
        { type: 'thinking', text: 'after tool', done: false },
        { type: 'text', text: 'answer', done: false },
        { type: 'done', done: true, generationTime: '2.0s' },
      ])
    );

    const { result } = renderHook(() => useTextGeneration(props));

    await act(async () => {
      await result.current.handleRespond('test prompt');
    });

    await waitFor(() => expect(result.current.isGenerating).toBe(false));

    const calls = props.updateOptimisticMessage.mock.calls as Array<
      [string, string, Partial<{ parts: MessagePart[] }>]
    >;

    // Find the LAST call that has two thinking parts (captures the final state of both segments)
    const twoThinkingCall = [...calls]
      .reverse()
      .find(
        ([, , update]) =>
          (update.parts ?? []).filter((p: MessagePart) => p.type === 'thinking').length === 2
      );

    expect(twoThinkingCall).toBeDefined();
    if (!twoThinkingCall) throw new Error('expected a two-thinking update call');
    const twoThinkingParts = (twoThinkingCall[2].parts ?? []).filter((p) => p.type === 'thinking');
    expect(twoThinkingParts[0].text).toBe('before tool');
    expect(twoThinkingParts[1].text).toBe('after tool');
  });
});

describe('useTextGeneration — text deltas reach the cache once per frame', () => {
  beforeEach(() => {
    mockStream.mockReset();
    mockGenerateChatTitle.mockReset();
  });

  type TextPatchCall = [string, string, { text?: string; isGenerating?: boolean }];

  /** The text the cache was handed by delta writes; the `done` patch also carries `text`, so it is left out. */
  const deltaWrites = (calls: TextPatchCall[]) =>
    calls.flatMap(([, , patch]) =>
      patch.text === undefined || patch.isGenerating !== undefined ? [] : [patch.text]
    );

  it('writes a burst of deltas as the first one plus the newest, before the next chunk kind', async () => {
    const props = makeProps();
    mockStream.mockImplementation(
      makeStreamFn([
        { type: 'text', text: 'a', done: false },
        { type: 'text', text: 'b', done: false },
        { type: 'text', text: 'c', done: false },
        { type: 'text', text: 'd', done: false },
        { type: 'tool_call_started', callId: 'c1', name: 'search', done: false },
        { type: 'done', done: true, generationTime: '1.0s' },
      ])
    );

    const { result } = renderHook(() => useTextGeneration(props));
    await act(async () => {
      await result.current.handleRespond('test prompt');
    });
    await waitFor(() => expect(result.current.isGenerating).toBe(false));

    const calls = props.updateOptimisticMessage.mock.calls as TextPatchCall[];
    const written = deltaWrites(calls);
    expect(
      written,
      `(text writes): expected the first delta, then the merged newest | received: ${JSON.stringify(written)}`
    ).toEqual(['a', 'abcd']);
  });

  it('puts the held text in the cache before the write that ends the turn', async () => {
    const props = makeProps();
    mockStream.mockImplementation(
      makeStreamFn([
        { type: 'text', text: 'one ', done: false },
        { type: 'text', text: 'two', done: false },
        { type: 'done', done: true, generationTime: '1.0s' },
      ])
    );

    const { result } = renderHook(() => useTextGeneration(props));
    await act(async () => {
      await result.current.handleRespond('test prompt');
    });
    await waitFor(() => expect(result.current.isGenerating).toBe(false));

    const calls = props.updateOptimisticMessage.mock.calls as TextPatchCall[];
    const deltaIndexes = calls.flatMap(([, , patch], index) =>
      patch.text !== undefined && patch.isGenerating === undefined ? [index] : []
    );
    const lastTextWrite = deltaIndexes.at(-1) ?? -1;
    const sealingWrite = calls.findIndex(([, , patch]) => patch.isGenerating === false);
    expect(calls[lastTextWrite]?.[2].text).toBe('one two');
    expect(
      lastTextWrite,
      `(write order): expected the text write before the sealing write | received: text at ${lastTextWrite}, sealing at ${sealingWrite}`
    ).toBeLessThan(sealingWrite);
  });

  it('writes the held text when the stream is stopped before it ends', async () => {
    const props = makeProps();
    const controllerDone = createDeferred<void>();
    mockStream.mockImplementation(
      (_req: unknown, onChunk: (chunk: { type: 'text'; text: string; done: false }) => void) => {
        onChunk({ type: 'text', text: 'a', done: false });
        onChunk({ type: 'text', text: 'b', done: false });
        return controllerDone.promise.then(() => {
          throw createAbortError();
        });
      }
    );

    const { result } = renderHook(() => useTextGeneration(props));
    let turn: Promise<boolean> = Promise.resolve(true);
    await act(async () => {
      turn = result.current.handleRespond('test prompt');
      await Promise.resolve();
    });
    await act(async () => {
      controllerDone.resolve();
      await turn;
    });

    const calls = props.updateOptimisticMessage.mock.calls as TextPatchCall[];
    const written = deltaWrites(calls);
    expect(
      written.at(-1),
      `(last text write on abort): expected the newest text | received: ${JSON.stringify(written)}`
    ).toBe('ab');
  });
});

describe('useTextGeneration — turn settings forwarding', () => {
  beforeEach(() => {
    mockStream.mockReset();
  });

  it('sends the shown thinking values, and leaves the iteration limit to the hub', async () => {
    const props = makeProps({ thinkingEnabled: false, reasoningEffort: 'high' });
    mockStream.mockImplementation(
      makeStreamFn([{ type: 'done', done: true, generationTime: '0.5s' }])
    );

    const { result } = renderHook(() => useTextGeneration(props));

    await act(async () => {
      await result.current.handleRespond('ping');
    });

    await waitFor(() => expect(result.current.isGenerating).toBe(false));

    expect(mockStream).toHaveBeenCalled();
    const firstCall = mockStream.mock.calls[0];
    expect(firstCall[0]).toMatchObject({ thinkingEnabled: false, reasoningEffort: 'high' });
    expect(firstCall[0]).not.toHaveProperty('maxToolIterations');
  });

  it('forwards contextSettings into the stream request body', async () => {
    const props = makeProps({
      contextSettings: {
        ...DEFAULT_CONTEXT_SETTINGS,
        warningThreshold: 0.88,
      },
    });
    mockStream.mockImplementation(
      makeStreamFn([{ type: 'done', done: true, generationTime: '0.5s' }])
    );

    const { result } = renderHook(() => useTextGeneration(props));

    await act(async () => {
      await result.current.handleRespond('ping');
    });

    await waitFor(() => expect(result.current.isGenerating).toBe(false));

    expect(mockStream).toHaveBeenCalled();
    const firstCall = mockStream.mock.calls[0];
    const request = firstCall[0] as { contextSettings?: typeof props.contextSettings };
    expect(request.contextSettings).toEqual(props.contextSettings);
  });

  it('forwards agent metadata into the stream request body', async () => {
    const props = makeProps({
      getAgentSelection: () => ({ agentId: 'default', agentName: 'Default' }),
    });
    mockStream.mockImplementation(
      makeStreamFn([{ type: 'done', done: true, generationTime: '0.5s' }])
    );

    const { result } = renderHook(() => useTextGeneration(props));

    await act(async () => {
      await result.current.handleRespond('ping');
    });

    await waitFor(() => expect(result.current.isGenerating).toBe(false));

    const firstCall = mockStream.mock.calls[0];
    const request = firstCall[0] as { agentId?: string; agentMode?: unknown };
    expect(request.agentId).toBe('default');
    // The mode axis is gone from the contract; TypeBox objects allow extra
    // properties, so only a negative assertion catches a leftover send site.
    expect(request).not.toHaveProperty('agentMode');
  });

  it('marks optimistic messages as agent interactions', async () => {
    const props = makeProps({
      getAgentSelection: () => ({ agentId: 'default', agentName: 'Default' }),
    });
    mockStream.mockImplementation(
      makeStreamFn([{ type: 'done', done: true, generationTime: '0.5s' }])
    );

    const { result } = renderHook(() => useTextGeneration(props));

    await act(async () => {
      await result.current.handleRespond('ping');
    });

    await waitFor(() => expect(result.current.isGenerating).toBe(false));

    expect(props.optimistic.appendOptimisticMessages).toHaveBeenCalledWith(
      'chat-1',
      expect.arrayContaining([
        expect.objectContaining({
          interactionMode: 'agent',
          agentId: 'default',
          agentName: 'Default',
        }),
      ])
    );
  });
});

describe('useTextGeneration — external turn header model', () => {
  beforeEach(() => {
    mockStream.mockReset();
    mockGenerateChatTitle.mockReset();
  });

  async function respondAndReadOptimisticModel(
    overrides: Partial<TextGenerationProps>
  ): Promise<string | undefined> {
    const props = makeProps(overrides);
    mockStream.mockImplementation(
      makeStreamFn([{ type: 'done', done: true, generationTime: '0.5s' }])
    );

    const { result } = renderHook(() => useTextGeneration(props));
    await act(async () => {
      await result.current.handleRespond('ping');
    });
    await waitFor(() => expect(result.current.isGenerating).toBe(false));

    const appendCall = (props.optimistic.appendOptimisticMessages as ReturnType<typeof jest.fn>)
      .mock.calls[0];
    expect(appendCall).toBeDefined();
    const appended = (appendCall?.[1] ?? []) as { role: string; modelName?: string }[];
    return appended.find((message) => message.role === 'ai')?.modelName;
  }

  it('names the vendor model the composer chose, not the MangoStudio one', async () => {
    expect(
      await respondAndReadOptimisticModel({
        getExternalRunnerTargetId: () => 'codex',
        getExternalTurnRequest: () => ({ model: 'gpt-5-codex' }),
      })
    ).toBe('gpt-5-codex');
  });

  // The vendor options are absent whenever the user left both alone, but the
  // turn is still external — the hub falls back to the vendor id there, and a
  // live label that disagreed would flip on reload.
  it('falls back to the vendor when no model was picked', async () => {
    expect(
      await respondAndReadOptimisticModel({
        getExternalRunnerTargetId: () => 'codex',
        getExternalTurnRequest: () => undefined,
      })
    ).toBe('codex');
  });

  it('keeps the MangoStudio model for a turn MangoStudio runs', async () => {
    expect(
      await respondAndReadOptimisticModel({ getExternalRunnerTargetId: () => undefined })
    ).toBe('test-model');
  });

  // The getter is optional, and a consumer that never wired it must not lose the
  // MangoStudio label it had before the external path existed.
  it('keeps the MangoStudio model when the runner getter is not wired', async () => {
    expect(await respondAndReadOptimisticModel({})).toBe('test-model');
  });
});

describe('useTextGeneration — a runner switch still being written', () => {
  beforeEach(() => {
    mockStream.mockReset();
    mockGenerateChatTitle.mockReset();
  });

  /**
   * The hub dispatches on the runner it has stored, so the stream must not open
   * until an optimistic switch has been answered — otherwise the turn runs on
   * the runner the user just replaced.
   *
   * The echo is deliberately not held back with it: the composer has to stay
   * immediate, and the label it writes is the runner the user chose.
   */
  it('opens the stream only after an in-flight runner switch settles', async () => {
    let settleRunnerWrite: ((stored: boolean) => void) | undefined;
    const props = makeProps({
      getExternalRunnerTargetId: () => 'codex',
      whenRunnerPersisted: () =>
        new Promise<boolean>((resolve) => {
          settleRunnerWrite = resolve;
        }),
    });
    mockStream.mockImplementation(
      makeStreamFn([{ type: 'done', done: true, generationTime: '0.5s' }])
    );

    const { result } = renderHook(() => useTextGeneration(props));
    let responded: Promise<boolean> | undefined;
    await act(async () => {
      responded = result.current.handleRespond('ping');
      await Promise.resolve();
    });

    expect(mockStream).not.toHaveBeenCalled();
    expect(props.optimistic.appendOptimisticMessages).toHaveBeenCalled();

    await act(async () => {
      settleRunnerWrite?.(true);
      await responded;
    });

    expect(mockStream).toHaveBeenCalled();
  });

  // A stop pressed while the switch is still open must still cancel the turn: the
  // abort controller is registered before the wait, not after it. Nothing was sent
  // by then, so the message goes back instead of vanishing.
  it('sends nothing after a stop pressed during the wait, and gives the text back', async () => {
    setComposerDraft('chat-1', '');
    let settleRunnerWrite: ((stored: boolean) => void) | undefined;
    const props = makeProps({
      whenRunnerPersisted: () =>
        new Promise<boolean>((resolve) => {
          settleRunnerWrite = resolve;
        }),
    });

    const { result } = renderHook(() => useTextGeneration(props));
    let sent: boolean | undefined;
    await act(async () => {
      const responded = result.current.handleRespond('stop me');
      result.current.handleStop();
      settleRunnerWrite?.(true);
      sent = await responded;
    });

    expect(result.current.isGenerating).toBe(false);
    expect(mockStream).not.toHaveBeenCalled();
    expect({ sent, draft: getComposerDraft('chat-1') }).toEqual({ sent: false, draft: 'stop me' });
    expect(props.optimistic.removeOptimisticMessages).toHaveBeenCalled();
  });
});

describe('useTextGeneration — subagent lifecycle events', () => {
  beforeEach(() => {
    mockStream.mockReset();
  });

  it('routes subagent delegation system events into the trace part', async () => {
    const props = makeProps({
      getAgentSelection: () => ({ agentId: 'default', agentName: 'Default' }),
    });
    mockStream.mockImplementation(
      makeStreamFn([
        {
          type: 'system_event',
          event: 'subagent_delegation_started',
          detail: 'call=delegate-1 target=explore',
          done: false,
        },
        {
          type: 'subagent_started',
          callId: 'delegate-1',
          agentId: 'explore',
          agentName: 'Explore',
          task: 'Inspect the code.',
          done: false,
        },
        {
          type: 'system_event',
          event: 'subagent_delegation_completed',
          detail: 'call=delegate-1 target=explore status=completed durationMs=12',
          done: false,
        },
        {
          type: 'subagent_completed',
          callId: 'delegate-1',
          agentId: 'explore',
          agentName: 'Explore',
          summary: 'Found it.',
          toolCallCount: 0,
          done: false,
        },
        { type: 'done', done: true, generationTime: '0.5s' },
      ])
    );

    const { result } = renderHook(() => useTextGeneration(props));

    await act(async () => {
      await result.current.handleRespond('delegate');
    });

    await waitFor(() => expect(result.current.isGenerating).toBe(false));

    const calls = props.updateOptimisticMessage.mock.calls as Array<
      [string, string, Partial<{ parts: MessagePart[] }>]
    >;
    const finalParts = [...calls]
      .reverse()
      .find(([, , update]) => update.parts !== undefined)?.[2].parts;
    const trace = finalParts?.find((part) => part.type === 'subagent_trace');

    expect(trace).toMatchObject({
      agentId: 'explore',
      agentName: 'Explore',
      events: [
        { event: 'delegation_started', detail: 'call=delegate-1 target=explore' },
        {
          event: 'delegation_completed',
          detail: 'call=delegate-1 target=explore status=completed durationMs=12',
        },
      ],
    });
    expect(finalParts?.some((part) => part.type === 'system_event')).toBe(false);
  });
});

describe('useTextGeneration — prompt title auto rename', () => {
  beforeEach(() => {
    mockStream.mockReset();
    mockGenerateChatTitle.mockReset();
  });

  it('renames a newly created timestamp chat from the first prompt', async () => {
    const props = makeProps({
      currentChatId: null,
      chats: {
        currentChatId: null,
        currentChat: null,
        createChat: jest.fn().mockResolvedValue({
          id: 'chat-new',
          title: 'New Chat [2026-05-09 07:05]',
          createdAt: 1,
          updatedAt: 1,
        }),
        updateChat: jest.fn().mockResolvedValue(undefined),
        loadChats: jest.fn().mockResolvedValue(undefined),
      } as unknown as TextGenerationProps['chats'],
    });
    mockStream.mockImplementation(
      makeStreamFn([{ type: 'done', done: true, generationTime: '0.5s' }])
    );

    const { result } = renderHook(() => useTextGeneration(props));

    await act(async () => {
      await result.current.handleRespond('Explain deterministic testing with Vitest');
    });

    await waitFor(() => expect(result.current.isGenerating).toBe(false));
    expect(props.chats.createChat).toHaveBeenCalledWith();
    await waitFor(() =>
      expect(props.chats.updateChat).toHaveBeenCalledWith('chat-new', {
        title: 'Explain deterministic testing...',
      })
    );
  });

  it('starts the prompt stream before model-generated title resolution', async () => {
    const title = createDeferred<{ title: string }>();
    const props = makeProps({
      chatTitleSettings: {
        ...DEFAULT_CHAT_TITLE_SETTINGS,
        strategy: 'model',
        preferredModel: 'title-model',
      },
      chats: {
        currentChatId: 'chat-1',
        currentChat: {
          id: 'chat-1',
          title: 'New Chat [2026-05-09 07:05]',
          createdAt: 1,
          updatedAt: 1,
        },
        createChat: jest.fn().mockResolvedValue({ id: 'chat-new' }),
        updateChat: jest.fn().mockResolvedValue(undefined),
        loadChats: jest.fn().mockResolvedValue(undefined),
      } as unknown as TextGenerationProps['chats'],
    });
    mockGenerateChatTitle.mockReturnValue(title.promise);
    mockStream.mockImplementation(
      makeStreamFn([{ type: 'done', done: true, generationTime: '0.5s' }])
    );

    const { result } = renderHook(() => useTextGeneration(props));

    await act(async () => {
      await result.current.handleRespond('Explain deterministic testing with Vitest');
    });

    expect(mockStream).toHaveBeenCalledWith(
      expect.objectContaining({ prompt: 'Explain deterministic testing with Vitest' }),
      expect.any(Function),
      expect.any(AbortSignal)
    );
    expect(props.chats.updateChat).not.toHaveBeenCalled();

    await act(async () => {
      title.resolve({ title: 'Generated title' });
      await title.promise;
    });

    await waitFor(() =>
      expect(props.chats.updateChat).toHaveBeenCalledWith('chat-1', { title: 'Generated title' })
    );
  });

  it('renames timestamp chats from prompt prefixes without blocking the prompt stream', async () => {
    const titleUpdate = createDeferred<void>();
    const props = makeProps({
      chats: {
        currentChatId: 'chat-1',
        currentChat: {
          id: 'chat-1',
          title: 'New Chat [2026-05-09 07:05]',
          createdAt: 1,
          updatedAt: 1,
        },
        createChat: jest.fn().mockResolvedValue({ id: 'chat-new' }),
        updateChat: jest.fn().mockReturnValue(titleUpdate.promise),
        loadChats: jest.fn().mockResolvedValue(undefined),
      } as unknown as TextGenerationProps['chats'],
    });
    mockStream.mockImplementation(
      makeStreamFn([{ type: 'done', done: true, generationTime: '0.5s' }])
    );

    const { result } = renderHook(() => useTextGeneration(props));

    await act(async () => {
      await result.current.handleRespond('Explain deterministic testing with Vitest');
    });

    expect(mockStream).toHaveBeenCalled();
    expect(props.chats.updateChat).toHaveBeenCalledWith('chat-1', {
      title: 'Explain deterministic testing...',
    });

    await act(async () => {
      titleUpdate.resolve(undefined);
      await titleUpdate.promise;
    });
  });

  it('keeps timestamp titles when prompt auto rename is disabled', async () => {
    const props = makeProps({
      chatTitleSettings: { ...DEFAULT_CHAT_TITLE_SETTINGS, autoRenameEnabled: false },
      chats: {
        currentChatId: 'chat-1',
        currentChat: {
          id: 'chat-1',
          title: 'New Chat [2026-05-09 07:05]',
          createdAt: 1,
          updatedAt: 1,
        },
        createChat: jest.fn().mockResolvedValue({ id: 'chat-new' }),
        updateChat: jest.fn().mockResolvedValue(undefined),
        loadChats: jest.fn().mockResolvedValue(undefined),
      } as unknown as TextGenerationProps['chats'],
    });
    mockStream.mockImplementation(
      makeStreamFn([{ type: 'done', done: true, generationTime: '0.5s' }])
    );

    const { result } = renderHook(() => useTextGeneration(props));

    await act(async () => {
      await result.current.handleRespond('Explain deterministic testing with Vitest');
    });

    await waitFor(() => expect(result.current.isGenerating).toBe(false));
    expect(props.chats.updateChat).not.toHaveBeenCalled();
  });

  it('uses the configured model to generate a chat title when selected', async () => {
    const props = makeProps({
      chatTitleSettings: {
        ...DEFAULT_CHAT_TITLE_SETTINGS,
        strategy: 'model',
        preferredModel: 'title-model',
      },
      chats: {
        currentChatId: 'chat-1',
        currentChat: {
          id: 'chat-1',
          title: 'New Chat [2026-05-09 07:05]',
          createdAt: 1,
          updatedAt: 1,
        },
        createChat: jest.fn().mockResolvedValue({ id: 'chat-new' }),
        updateChat: jest.fn().mockResolvedValue(undefined),
        loadChats: jest.fn().mockResolvedValue(undefined),
      } as unknown as TextGenerationProps['chats'],
    });
    mockGenerateChatTitle.mockResolvedValue({ title: 'Generated title' });
    mockStream.mockImplementation(
      makeStreamFn([{ type: 'done', done: true, generationTime: '0.5s' }])
    );

    const { result } = renderHook(() => useTextGeneration(props));

    await act(async () => {
      await result.current.handleRespond('Explain deterministic testing with Vitest');
    });

    await waitFor(() => expect(result.current.isGenerating).toBe(false));
    expect(mockGenerateChatTitle).toHaveBeenCalledWith({
      prompt: 'Explain deterministic testing with Vitest',
      model: 'title-model',
    });
    await waitFor(() =>
      expect(props.chats.updateChat).toHaveBeenCalledWith('chat-1', { title: 'Generated title' })
    );
  });

  it('falls back to the prompt title when model title generation fails', async () => {
    const props = makeProps({
      chatTitleSettings: { ...DEFAULT_CHAT_TITLE_SETTINGS, strategy: 'model' },
      chats: {
        currentChatId: 'chat-1',
        currentChat: {
          id: 'chat-1',
          title: 'New Chat [2026-05-09 07:05]',
          createdAt: 1,
          updatedAt: 1,
        },
        createChat: jest.fn().mockResolvedValue({ id: 'chat-new' }),
        updateChat: jest.fn().mockResolvedValue(undefined),
        loadChats: jest.fn().mockResolvedValue(undefined),
      } as unknown as TextGenerationProps['chats'],
    });
    mockGenerateChatTitle.mockRejectedValue(new Error('provider unavailable'));
    mockStream.mockImplementation(
      makeStreamFn([{ type: 'done', done: true, generationTime: '0.5s' }])
    );

    const { result } = renderHook(() => useTextGeneration(props));

    await act(async () => {
      await result.current.handleRespond('Explain deterministic testing with Vitest');
    });

    await waitFor(() => expect(result.current.isGenerating).toBe(false));
    expect(mockGenerateChatTitle).toHaveBeenCalledWith({
      prompt: 'Explain deterministic testing with Vitest',
      model: 'test-model',
    });
    await waitFor(() =>
      expect(props.chats.updateChat).toHaveBeenCalledWith('chat-1', {
        title: 'Explain deterministic testing...',
      })
    );
  });
});

describe('useTextGeneration — server message id reconciliation', () => {
  beforeEach(() => {
    mockStream.mockReset();
  });

  it('replaces optimistic message ids from stream events without refreshing existing chats', async () => {
    const props = makeProps();
    mockStream.mockImplementation(
      makeStreamFn([
        { type: 'user_message_id', messageId: 'server-user-1', done: false },
        { type: 'text', text: 'hello', done: false },
        { type: 'done', done: true, messageId: 'server-ai-1', generationTime: '0.5s' },
      ])
    );

    const { result } = renderHook(() => useTextGeneration(props));

    await act(async () => {
      await result.current.handleRespond('ping');
    });

    await waitFor(() => expect(result.current.isGenerating).toBe(false));

    expect(props.optimistic.updateOptimisticMessage).toHaveBeenCalledWith(
      'chat-1',
      expect.stringContaining('optimistic-user'),
      expect.objectContaining({ id: 'server-user-1' })
    );
    expect(props.optimistic.updateOptimisticMessage).toHaveBeenCalledWith(
      'chat-1',
      expect.stringContaining('optimistic-ai'),
      expect.objectContaining({ id: 'server-ai-1', isGenerating: false })
    );
    expect(props.chats.loadChats).not.toHaveBeenCalled();
  });
});

describe('useTextGeneration — failure surfaced as timeline item', () => {
  beforeEach(() => {
    mockStream.mockReset();
  });

  it('appends a localized error message part when the stream throws', async () => {
    const props = makeProps();
    mockStream.mockImplementation(() => Promise.reject(new Error('network boom')));

    const { result } = renderHook(() => useTextGeneration(props));

    await act(async () => {
      await result.current.handleRespond('test prompt');
    });

    await waitFor(() => expect(result.current.isGenerating).toBe(false));

    const calls = props.updateOptimisticMessage.mock.calls as Array<
      [string, string, Partial<{ parts: MessagePart[]; isGenerating: boolean }>]
    >;

    const finalCall = [...calls].reverse().find(([, , update]) => update.isGenerating === false);
    expect(finalCall).toBeDefined();
    if (!finalCall) throw new Error('expected a terminal update');
    const errorParts = (finalCall[2].parts ?? []).filter((p) => p.type === 'error');
    expect(errorParts).toHaveLength(1);
    expect(errorParts[0].type === 'error' && errorParts[0].text).toBe(
      'Failed to get a response. Please try again.'
    );
  });

  /**
   * The refusal's reason, said in the user's language.
   *
   * The server sends `unavailableReason` as a field rather than interpolating
   * it into its sentence — `version-unsupported` is developer vocabulary, and
   * the catalog that turns it into a sentence lives on this side. Without this
   * the user reads the bare English fallback and learns nothing the old
   * interpolated message did not already tell them.
   */
  it('renders a preflight refusal in the user’s language, from its reason', async () => {
    const props = makeProps();
    mockStream.mockImplementation(() =>
      Promise.reject(
        new ApiError({
          error: 'This agent cannot run here right now.',
          code: 'CONFLICT',
          details: { unavailableReason: 'signed-out' },
        })
      )
    );

    const { result } = renderHook(() => useTextGeneration(props));

    await act(async () => {
      await result.current.handleRespond('test prompt');
    });

    await waitFor(() => expect(result.current.isGenerating).toBe(false));

    const calls = props.updateOptimisticMessage.mock.calls as Array<
      [string, string, Partial<{ parts: MessagePart[]; isGenerating: boolean }>]
    >;
    const finalCall = [...calls].reverse().find(([, , update]) => update.isGenerating === false);
    if (!finalCall) throw new Error('expected a terminal update');
    const errorParts = (finalCall[2].parts ?? []).filter((p) => p.type === 'error');
    expect(errorParts[0]?.type === 'error' && errorParts[0].text).toBe(
      en.externalAgents.unavailable['signed-out']
    );
  });

  it('names the build an outdated agent needs when the hub refused the send', async () => {
    const props = makeProps();
    mockStream.mockImplementation(() =>
      Promise.reject(
        new ApiError({
          error: 'This agent cannot run here right now.',
          code: 'UNSUPPORTED',
          details: { unavailableReason: 'version-unsupported', requiredVersion: '0.154.0' },
        })
      )
    );

    const { result } = renderHook(() => useTextGeneration(props));

    await act(async () => {
      await result.current.handleRespond('test prompt');
    });

    await waitFor(() => expect(result.current.isGenerating).toBe(false));

    const calls = props.updateOptimisticMessage.mock.calls as Array<
      [string, string, Partial<{ parts: MessagePart[]; isGenerating: boolean }>]
    >;
    const finalCall = [...calls].reverse().find(([, , update]) => update.isGenerating === false);
    if (!finalCall) throw new Error('expected a terminal update');
    const errorParts = (finalCall[2].parts ?? []).filter((p) => p.type === 'error');
    expect(errorParts[0]?.type === 'error' && errorParts[0].text).toBe(
      'Update this agent to 0.154.0 or later on this machine'
    );
  });

  // A dropped socket rejects out of the reader as a network error, not an
  // abort, so it lands here rather than in the abort branch. The card it leaves
  // behind at `generating` is the same one, and nothing downstream settles it.
  it('settles a still-generating image card when the stream throws', async () => {
    const props = makeProps();
    mockStream.mockImplementation(
      (
        _req: unknown,
        onChunk: (chunk: Parameters<Parameters<typeof respondTextStream>[1]>[0]) => void
      ) => {
        onChunk({
          type: 'image_generation_started',
          imageId: 'img-1',
          toolCallId: 'image-call-1',
          prompt: 'Paint mangoes',
          done: false,
        });
        return Promise.reject(new Error('network boom'));
      }
    );

    const { result } = renderHook(() => useTextGeneration(props));

    await act(async () => {
      await result.current.handleRespond('draw');
    });

    await waitFor(() => expect(result.current.isGenerating).toBe(false));

    const calls = props.updateOptimisticMessage.mock.calls as Array<
      [string, string, Partial<{ parts: MessagePart[]; isGenerating: boolean }>]
    >;
    const finalCall = [...calls].reverse().find(([, , update]) => update.isGenerating === false);
    if (!finalCall) throw new Error('expected a terminal update');

    expect(finalCall[2].parts).toContainEqual({
      type: 'generated_image',
      imageId: 'img-1',
      toolCallId: 'image-call-1',
      status: 'error',
      prompt: 'Paint mangoes',
      error: en.errors.imageGenerationInterrupted,
    });
    // The error part still lands: settling the card explains the picture, not
    // the turn.
    expect(finalCall[2].parts).toContainEqual({
      type: 'error',
      text: en.errors.textGenerationFailed,
    });
  });

  it('uses the localized fallback when the stream throws a non-Error value', async () => {
    const props = makeProps();
    mockStream.mockImplementation(() => Promise.reject('offline'));

    const { result } = renderHook(() => useTextGeneration(props));

    await act(async () => {
      await result.current.handleRespond('test prompt');
    });

    await waitFor(() => expect(result.current.isGenerating).toBe(false));

    const calls = props.updateOptimisticMessage.mock.calls as Array<
      [string, string, Partial<{ parts: MessagePart[]; isGenerating: boolean; text: string }>]
    >;

    const finalCall = [...calls].reverse().find(([, , update]) => update.isGenerating === false);
    expect(finalCall).toBeDefined();
    if (!finalCall) throw new Error('expected a terminal update');
    expect(finalCall[2].text).toBe('Failed to get a response. Please try again.');
    expect(finalCall[2].parts).toContainEqual({
      type: 'error',
      text: 'Failed to get a response. Please try again.',
    });
  });

  it('does not duplicate error parts when stream yielded an error chunk before throwing', async () => {
    const props = makeProps();
    mockStream.mockImplementation((_req, onChunk) => {
      onChunk({ type: 'error', error: 'upstream error', done: true });
      return Promise.reject(new Error('trailing throw'));
    });

    const { result } = renderHook(() => useTextGeneration(props));

    await act(async () => {
      await result.current.handleRespond('test prompt');
    });

    await waitFor(() => expect(result.current.isGenerating).toBe(false));

    const calls = props.updateOptimisticMessage.mock.calls as Array<
      [string, string, Partial<{ parts: MessagePart[]; isGenerating: boolean }>]
    >;

    const finalCall = [...calls].reverse().find(([, , update]) => update.isGenerating === false);
    expect(finalCall).toBeDefined();
    if (!finalCall) throw new Error('expected a terminal update');
    const errorParts = (finalCall[2].parts ?? []).filter((p) => p.type === 'error');
    expect(errorParts).toHaveLength(1);
  });
});

describe('useTextGeneration — toolIntent forwarding', () => {
  beforeEach(() => {
    mockStream.mockReset();
  });

  it('forwards toolIntent in the stream request when provided', async () => {
    const props = makeProps();
    mockStream.mockImplementation(
      makeStreamFn([{ type: 'done', done: true, generationTime: '0.5s' }])
    );

    const { result } = renderHook(() => useTextGeneration(props));

    await act(async () => {
      await result.current.handleRespond('generate an image', 'image_generation_requested');
    });

    await waitFor(() => expect(result.current.isGenerating).toBe(false));

    expect(mockStream).toHaveBeenCalled();
    const firstCall = mockStream.mock.calls[0];
    const request = firstCall[0] as { toolIntent?: string };
    expect(request.toolIntent).toBe('image_generation_requested');
  });

  it('omits toolIntent when not provided', async () => {
    const props = makeProps();
    mockStream.mockImplementation(
      makeStreamFn([{ type: 'done', done: true, generationTime: '0.5s' }])
    );

    const { result } = renderHook(() => useTextGeneration(props));

    await act(async () => {
      await result.current.handleRespond('hello');
    });

    await waitFor(() => expect(result.current.isGenerating).toBe(false));

    expect(mockStream).toHaveBeenCalled();
    const firstCall = mockStream.mock.calls[0];
    const request = firstCall[0] as { toolIntent?: string };
    expect(request.toolIntent).toBeUndefined();
  });
});

describe('useTextGeneration — a first message whose chat cannot be started', () => {
  beforeEach(() => {
    mockStream.mockReset();
    mockStream.mockImplementation(
      makeStreamFn([{ type: 'done', done: true, generationTime: '0.5s' }])
    );
    setComposerDraft(null, '');
    setComposerDraft('chat-new', '');
    spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  function propsWithoutChat(
    createChat: jest.Mock,
    overrides: Partial<TextGenerationProps> = {}
  ): ReturnType<typeof makeProps> {
    return makeProps({
      chats: {
        currentChatId: null,
        currentChat: null,
        createChat,
        updateChat: jest.fn().mockResolvedValue(undefined),
        loadChats: jest.fn().mockResolvedValue(undefined),
      } as unknown as TextGenerationProps['chats'],
      currentChatId: null,
      ...overrides,
    });
  }

  it('gives the message back, says so once, and accepts the next send', async () => {
    const createChat = jest
      .fn()
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValue({ id: 'chat-new' });
    const props = propsWithoutChat(createChat);
    const { result } = renderHook(() => useTextGeneration(props));

    let rejection: unknown;
    await act(async () => {
      await result.current.handleRespond('hello').catch((error: unknown) => {
        rejection = error;
      });
    });

    expect(result.current.isGenerating).toBe(false);
    expect(rejection).toBeUndefined();
    expect(getComposerDraft(null)).toBe('hello');
    expect(screen.getAllByText(en.chat.newChatFailed)).toHaveLength(1);
    expect(mockStream).not.toHaveBeenCalled();

    await act(() => result.current.handleRespond('hello'));
    expect(mockStream).toHaveBeenCalledTimes(1);
    expect(result.current.isGenerating).toBe(false);
  });

  it('puts the message in the new chat when only its setup failed', async () => {
    const props = propsWithoutChat(jest.fn().mockResolvedValue({ id: 'chat-new' }), {
      onChatCreated: () => Promise.reject(new ApiError({ error: 'Unknown runner' })),
    });
    const { result } = renderHook(() => useTextGeneration(props));

    await act(() => result.current.handleRespond('hello').catch(() => undefined));

    expect(result.current.isGenerating).toBe(false);
    expect(getComposerDraft('chat-new')).toBe('hello');
    expect(getComposerDraft(null)).toBe('');
    expect(screen.getAllByText('Unknown runner')).toHaveLength(1);
    expect(mockStream).not.toHaveBeenCalled();
  });

  it('sends nothing when the hub refused the runner or permissions chosen before the chat existed', async () => {
    const props = propsWithoutChat(jest.fn().mockResolvedValue({ id: 'chat-new' }), {
      onChatCreated: () => Promise.resolve(null),
    });
    const { result } = renderHook(() => useTextGeneration(props));

    let sent: boolean | undefined;
    await act(async () => {
      sent = await result.current.handleRespond('hello');
    });

    expect(mockStream).not.toHaveBeenCalled();
    expect(sent).toBe(false);
    expect(result.current.isGenerating).toBe(false);
    expect(getComposerDraft('chat-new')).toBe('hello');
    expect(screen.getAllByText(en.chat.sendStoppedUnsavedChoice)).toHaveLength(1);
  });

  it('starts one chat when a second send arrives while it is being created', async () => {
    const creation = createDeferred<{ id: string }>();
    const createChat = jest.fn(() => creation.promise);
    const props = propsWithoutChat(createChat);
    const { result } = renderHook(() => useTextGeneration(props));

    await act(async () => {
      const first = result.current.handleRespond('hello');
      const second = result.current.handleRespond('hello again');
      creation.resolve({ id: 'chat-new' });
      await Promise.all([first, second]);
    });

    expect(createChat).toHaveBeenCalledTimes(1);
    expect(mockStream).toHaveBeenCalledTimes(1);
  });

  it('sends nothing when stopped while the chat is being created, and gives the message back', async () => {
    const creation = createDeferred<{ id: string }>();
    const onChatCreated = jest.fn().mockResolvedValue({ agentId: 'default' });
    const props = propsWithoutChat(
      jest.fn(() => creation.promise),
      { onChatCreated }
    );
    const { result } = renderHook(() => useTextGeneration(props));

    await act(async () => {
      const send = result.current.handleRespond('hello');
      result.current.handleStop();
      creation.resolve({ id: 'chat-new' });
      await send;
    });

    expect(mockStream).not.toHaveBeenCalled();
    expect(props.optimistic.appendOptimisticMessages).not.toHaveBeenCalled();
    expect(result.current.isGenerating).toBe(false);
    expect(getComposerDraft('chat-new')).toBe('hello');
    // The chat exists whether or not the message was sent, so it is still set up.
    expect(onChatCreated).toHaveBeenCalledWith('chat-new');

    // The stop was for that send only.
    await act(() => result.current.handleRespond('hello'));
    expect(mockStream).toHaveBeenCalledTimes(1);
  });
});

describe('useTextGeneration — stream metadata and abort lifecycle', () => {
  beforeEach(() => {
    mockStream.mockReset();
    mockInvalidateGitState.mockClear();
  });

  it('refreshes repository state when a turn completes', async () => {
    const props = makeProps();
    mockStream.mockImplementation(
      makeStreamFn([{ type: 'done', done: true, generationTime: '0.5s' }])
    );

    const { result } = renderHook(() => useTextGeneration(props));
    await act(async () => {
      await result.current.handleRespond('inspect the repository');
    });

    expect(mockInvalidateGitState).toHaveBeenCalledWith(expect.anything(), 'chat-1');
  });

  it('updates context info from stream metadata chunks', async () => {
    const props = makeProps();
    mockStream.mockImplementation(
      makeStreamFn([
        {
          type: 'context_info',
          estimatedInputTokens: 2048,
          contextLimit: 8192,
          estimatedUsageRatio: 0.25,
          mode: 'stateful',
          severity: 'info',
          done: false,
        },
        { type: 'done', done: true, generationTime: '0.5s' },
      ])
    );

    const { result } = renderHook(() => useTextGeneration(props));

    await act(async () => {
      await result.current.handleRespond('ping');
    });

    await waitFor(() =>
      expect(result.current.contextInfo).toEqual({
        estimatedInputTokens: 2048,
        contextLimit: 8192,
        estimatedUsageRatio: 0.25,
        mode: 'stateful',
        severity: 'info',
      })
    );
  });

  it('captures fallback notices from metadata chunks', async () => {
    const props = makeProps();
    mockStream.mockImplementation(
      makeStreamFn([
        {
          type: 'fallback_notice',
          from: 'gpt-5',
          to: 'gpt-4.1',
          reason: 'provider overload',
          done: false,
        },
        { type: 'done', done: true, generationTime: '0.5s' },
      ])
    );

    const { result } = renderHook(() => useTextGeneration(props));

    await act(async () => {
      await result.current.handleRespond('ping');
    });

    await waitFor(() =>
      expect(result.current.fallbackNotice).toEqual({
        from: 'gpt-5',
        to: 'gpt-4.1',
        reason: 'provider overload',
      })
    );
  });

  describe('a turn that keeps streaming after the user opens another chat', () => {
    /** Sends in chat-1, opens chat-2, and hands back the running turn's chunk callback. */
    async function startTurnThenOpenAnotherChat() {
      const held: { emit?: Parameters<typeof respondTextStream>[1]; finish?: () => void } = {};
      mockStream.mockImplementation(
        (_req: unknown, onChunk: Parameters<typeof respondTextStream>[1]) =>
          new Promise<void>((resolve) => {
            held.emit = onChunk;
            held.finish = resolve;
          })
      );
      const props = makeProps();
      const view = renderHook(
        ({ openChatId }: { openChatId: string }) =>
          useTextGeneration({
            ...props,
            chats: { ...props.chats, currentChatId: openChatId },
            currentChatId: openChatId,
          }),
        { initialProps: { openChatId: 'chat-1' } }
      );
      let turn: Promise<boolean> | undefined;
      act(() => {
        turn = view.result.current.handleRespond('ping');
      });
      await waitFor(() => expect(held.emit).toBeDefined());
      view.rerender({ openChatId: 'chat-2' });
      return {
        ...view,
        emit: (chunk: Parameters<NonNullable<typeof held.emit>>[0]) =>
          act(() => held.emit?.(chunk)),
        finish: () =>
          act(async () => {
            held.finish?.();
            await turn;
          }),
      };
    }

    it('keeps its context usage out of the open chat', async () => {
      const { result, rerender, emit, finish } = await startTurnThenOpenAnotherChat();
      const usage = {
        estimatedInputTokens: 7800,
        contextLimit: 8192,
        estimatedUsageRatio: 0.95,
        mode: 'stateful' as const,
        severity: 'critical' as const,
      };

      emit({ type: 'context_info', ...usage, done: false });
      expect(result.current.contextInfo).toBeNull();

      rerender({ openChatId: 'chat-1' });
      expect(result.current.contextInfo).toEqual(usage);
      await finish();
    });

    it('keeps its fallback notice out of the open chat', async () => {
      const { result, rerender, emit, finish } = await startTurnThenOpenAnotherChat();
      const notice = { from: 'gpt-5', to: 'gpt-4.1', reason: 'provider overload' };

      emit({ type: 'fallback_notice', ...notice, done: false });
      expect(result.current.fallbackNotice).toBeNull();

      rerender({ openChatId: 'chat-1' });
      expect(result.current.fallbackNotice).toEqual(notice);
      await finish();
    });

    it('keeps its vendor thread usage out of the open chat', async () => {
      const { result, rerender, emit, finish } = await startTurnThenOpenAnotherChat();

      emit({ type: 'external_thread_usage', usage: { contextWindowTokens: 200_000 }, done: false });
      expect(result.current.threadUsage).toBeNull();

      rerender({ openChatId: 'chat-1' });
      expect(result.current.threadUsage?.contextWindowTokens).toBe(200_000);
      await finish();
    });
  });

  it('drops a fallback notice when the next turn starts', async () => {
    mockStream.mockImplementationOnce(
      makeStreamFn([
        { type: 'fallback_notice', from: 'gpt-5', to: 'gpt-4.1', reason: 'overload', done: false },
        { type: 'done', done: true, generationTime: '0.5s' },
      ])
    );
    const props = makeProps();
    const { result } = renderHook(() => useTextGeneration(props));
    await act(() => result.current.handleRespond('ping'));
    expect(result.current.fallbackNotice?.to).toBe('gpt-4.1');

    mockStream.mockImplementationOnce(
      makeStreamFn([{ type: 'done', done: true, generationTime: '0.5s' }])
    );
    await act(() => result.current.handleRespond('ping again'));
    expect(result.current.fallbackNotice).toBeNull();
  });

  it('marks the optimistic assistant message as stopped after an abort', async () => {
    const props = makeProps();
    mockStream.mockImplementation(
      makeAbortableStreamFn([{ type: 'text', text: 'partial answer', done: false }])
    );

    const { result } = renderHook(() => useTextGeneration(props));

    await act(async () => {
      const responsePromise = result.current.handleRespond('stop me');
      await waitFor(() => expect(mockStream).toHaveBeenCalled());
      result.current.handleStop();
      await responsePromise;
    });

    await waitFor(() => expect(result.current.isGenerating).toBe(false));
    expect(props.optimistic.updateOptimisticMessage).toHaveBeenCalledWith(
      'chat-1',
      expect.stringContaining('optimistic-ai'),
      { isGenerating: false }
    );
  });

  // The abort paths that are left — a cancel POST that never landed, a socket
  // that dropped — end the stream before the events that settle an image card
  // are read. Nothing else will move it off `generating`.
  it('settles a still-generating image card when the reader is torn down', async () => {
    const props = makeProps();
    mockStream.mockImplementation(
      makeAbortableStreamFn([
        {
          type: 'image_generation_started',
          imageId: 'img-1',
          toolCallId: 'image-call-1',
          prompt: 'Paint mangoes',
          done: false,
        },
      ])
    );

    const { result } = renderHook(() => useTextGeneration(props));

    await act(async () => {
      const responsePromise = result.current.handleRespond('draw');
      await waitFor(() => expect(mockStream).toHaveBeenCalled());
      result.current.handleStop();
      await responsePromise;
    });

    await waitFor(() => expect(result.current.isGenerating).toBe(false));
    expect(props.updateOptimisticMessage).toHaveBeenCalledWith(
      'chat-1',
      expect.stringContaining('optimistic-ai'),
      {
        isGenerating: false,
        parts: [
          expect.objectContaining({
            type: 'generated_image',
            imageId: 'img-1',
            status: 'error',
            error: en.errors.imageGenerationInterrupted,
          }),
        ],
      }
    );
  });
});

describe('useTextGeneration — interrupted turn actions', () => {
  beforeEach(() => {
    mockStream.mockReset();
    mockCancelInterruptedTurn.mockReset();
    mockDismissInterruptedTurn.mockReset();
  });

  it('starts a bounded continuation with the selected retry call ids', async () => {
    const props = makeProps();
    mockStream.mockImplementation(
      makeStreamFn([
        { type: 'user_message_id', messageId: 'resume-user', done: false },
        { type: 'assistant_message_id', messageId: 'resume-ai', done: false },
        { type: 'done', messageId: 'resume-ai', generationTime: '0.5s', done: true },
      ])
    );
    const { result } = renderHook(() => useTextGeneration(props));

    await act(async () => {
      await result.current.handleResumeInterruptedTurn('interrupted-ai', ['read-1']);
    });

    expect(mockStream).toHaveBeenCalledWith(
      expect.objectContaining({
        chatId: 'chat-1',
        recovery: {
          messageId: 'interrupted-ai',
          requestId: expect.any(String),
          retryCallIds: ['read-1'],
        },
      }),
      expect.any(Function),
      expect.any(AbortSignal)
    );
    expect(props.optimistic.appendOptimisticMessages).toHaveBeenCalledTimes(1);
    expect(props.optimistic.updateOptimisticMessage).toHaveBeenCalledWith(
      'chat-1',
      expect.stringContaining('optimistic-ai'),
      { id: 'resume-ai' }
    );
  });

  it('surfaces a failed continuation so the recovery action can be retried', async () => {
    const props = makeProps();
    mockStream.mockRejectedValue(new Error('Resume rejected'));
    const { result } = renderHook(() => useTextGeneration(props));

    // `expect(act(...)).rejects` never settles: the harness's `act` returns a
    // thenable bun's `expect().rejects` does not recognize as a promise, so
    // the assertion has to sit on the call itself, inside `act`.
    await act(async () => {
      await expect(
        result.current.handleResumeInterruptedTurn('interrupted-ai', [])
      ).rejects.toThrow('Resume rejected');
    });
  });

  // `/recovery/cancel` returns as soon as the turn is told to stop, and the
  // cancelled turn keeps yielding after that — the `image_generation_failed`
  // events for the images it never reached are what settle those cards. A stop
  // that tore the reader down dropped them and left the cards pulsing.
  it('keeps reading after a stop so the cancelled turn can settle its own cards', async () => {
    const props = makeProps();
    const cancelReturned = createDeferred<void>();
    const serverError = 'The turn was interrupted before this image was generated.';
    let abortedWhenSettled = true;

    mockCancelInterruptedTurn.mockResolvedValue(undefined);
    mockStream.mockImplementation(
      async (
        _req: unknown,
        onChunk: (chunk: Parameters<Parameters<typeof respondTextStream>[1]>[0]) => void,
        signal?: AbortSignal
      ) => {
        onChunk({ type: 'assistant_message_id', messageId: 'server-ai', done: false });
        onChunk({
          type: 'image_generation_started',
          imageId: 'img-1',
          toolCallId: 'image-call-1',
          prompt: 'Paint mangoes',
          done: false,
        });

        await new Promise<void>((resolve, reject) => {
          if (signal?.aborted) {
            reject(createAbortError());
            return;
          }
          signal?.addEventListener('abort', () => reject(createAbortError()), { once: true });
          void cancelReturned.promise.then(resolve);
        });

        abortedWhenSettled = signal?.aborted ?? false;
        onChunk({
          type: 'image_generation_failed',
          imageId: 'img-1',
          toolCallId: 'image-call-1',
          prompt: 'Paint mangoes',
          error: serverError,
          done: false,
        });
      }
    );

    const { result } = renderHook(() => useTextGeneration(props));
    let responded!: Promise<boolean>;

    await act(async () => {
      responded = result.current.handleRespond('draw');
      await Promise.resolve();
    });

    await act(async () => {
      result.current.handleStop();
      await Promise.resolve();
    });

    expect(mockCancelInterruptedTurn).toHaveBeenCalledWith('chat-1', 'server-ai');

    await act(async () => {
      cancelReturned.resolve();
      await responded;
    });

    expect(abortedWhenSettled).toBe(false);
    expect(props.updateOptimisticMessage).toHaveBeenCalledWith(
      'chat-1',
      'server-ai',
      expect.objectContaining({
        parts: [
          expect.objectContaining({
            type: 'generated_image',
            imageId: 'img-1',
            status: 'error',
            error: serverError,
          }),
        ],
      })
    );

    // A cancelled turn is closed by `finalizeInterruptedTurn`, which yields no
    // `done`, so nothing in the stream takes the row off `isGenerating` and
    // nothing throws either. Without a terminal patch here the row reads as
    // `working` forever: no copy, no revert, and a working row under cards the
    // stream already settled.
    const calls = props.updateOptimisticMessage.mock.calls as Array<
      [string, string, Partial<{ isGenerating: boolean }>]
    >;
    expect(calls.some(([, , update]) => update.isGenerating === false)).toBe(true);
  });

  // The first press waits for the server. A turn the server cannot end
  // promptly — an image already in flight with the provider — would otherwise
  // leave the user with no way out but a reload.
  it('tears the reader down on a second stop press', async () => {
    const props = makeProps();
    let observedSignal: AbortSignal | undefined;

    mockCancelInterruptedTurn.mockResolvedValue(undefined);
    mockStream.mockImplementation(
      (
        _req: unknown,
        onChunk: (chunk: Parameters<Parameters<typeof respondTextStream>[1]>[0]) => void,
        signal?: AbortSignal
      ) => {
        observedSignal = signal;
        onChunk({ type: 'assistant_message_id', messageId: 'server-ai', done: false });
        // The server that never closes: only an abort ends this.
        return new Promise<void>((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(createAbortError()), { once: true });
        });
      }
    );

    const { result } = renderHook(() => useTextGeneration(props));
    let responded!: Promise<boolean>;

    await act(async () => {
      responded = result.current.handleRespond('draw');
      await Promise.resolve();
    });

    await act(async () => {
      result.current.handleStop();
      await Promise.resolve();
    });
    expect(observedSignal?.aborted).toBe(false);

    await act(async () => {
      result.current.handleStop();
      await responded;
    });

    expect(observedSignal?.aborted).toBe(true);
    expect(mockCancelInterruptedTurn).toHaveBeenCalledTimes(1);
  });

  // The cancel POST settles whenever the network lets it. By then the ref may
  // hold the controller of a turn the user has since sent, so the fallback has
  // to abort the stream this cancel belonged to, not whichever is current.
  it('does not abort a later turn when the cancel fails after this one ended', async () => {
    const props = makeProps();
    let failCancel!: () => void;
    mockCancelInterruptedTurn.mockImplementation(
      () =>
        new Promise<void>((_resolve, reject) => {
          failCancel = () => reject(new Error('cancel timed out'));
        })
    );

    const signals: (AbortSignal | undefined)[] = [];
    const finishSecondTurn = createDeferred<void>();
    mockStream.mockImplementation(
      (
        _req: unknown,
        onChunk: (chunk: Parameters<Parameters<typeof respondTextStream>[1]>[0]) => void,
        signal?: AbortSignal
      ) => {
        signals.push(signal);
        const turnIndex = signals.length;
        onChunk({
          type: 'assistant_message_id',
          messageId: `server-ai-${turnIndex}`,
          done: false,
        });
        return new Promise<void>((resolve, reject) => {
          signal?.addEventListener('abort', () => reject(createAbortError()), { once: true });
          if (turnIndex === 2) void finishSecondTurn.promise.then(resolve);
        });
      }
    );

    const { result } = renderHook(() => useTextGeneration(props));

    let firstTurn!: Promise<boolean>;
    await act(async () => {
      firstTurn = result.current.handleRespond('draw');
      await Promise.resolve();
    });

    // First press hands the stop to the server; second is the hard kill that
    // ends this turn while the cancel POST is still in flight.
    await act(async () => {
      result.current.handleStop();
      await Promise.resolve();
    });
    await act(async () => {
      result.current.handleStop();
      await firstTurn;
    });

    let secondTurn!: Promise<boolean>;
    await act(async () => {
      secondTurn = result.current.handleRespond('again');
      await Promise.resolve();
    });
    expect(signals).toHaveLength(2);

    // The first turn's cancel fails now, long after that turn ended.
    await act(async () => {
      failCancel();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(signals[0]?.aborted).toBe(true);
    expect(signals[1]?.aborted).toBe(false);

    await act(async () => {
      finishSecondTurn.resolve();
      await secondTurn;
    });
  });

  it('dismisses the interrupted checkpoint for the current chat', async () => {
    const props = makeProps();
    mockDismissInterruptedTurn.mockResolvedValue(undefined);
    const { result } = renderHook(() => useTextGeneration(props));

    await act(async () => {
      await result.current.handleDismissInterruptedTurn('interrupted-ai');
    });

    expect(mockDismissInterruptedTurn).toHaveBeenCalledWith('chat-1', 'interrupted-ai');
  });
});

describe('useTextGeneration — transcript reconciliation with the persisted turn', () => {
  const CHATS_TOPIC = 'chats';

  beforeEach(() => {
    mockStream.mockReset();
    mockCancelInterruptedTurn.mockReset();
    fakeRealtime.reset();
  });

  /** Renders the hook plus a probe for the QueryClient the wrapper installed. */
  function renderWithQueryClient(props: TextGenerationProps) {
    return renderHook(() => ({
      generation: useTextGeneration(props),
      queryClient: useQueryClient(),
    }));
  }

  function messagesInvalidations(spy: ReturnType<typeof spyOn>) {
    return spy.mock.calls.filter(([filters]: [{ queryKey?: unknown } | undefined]) => {
      const queryKey = filters?.queryKey;
      return Array.isArray(queryKey) && queryKey[0] === 'messages';
    });
  }

  // The checkpoint's resume affordance travels only in the persisted parts —
  // no stream event carries it — and the server has always persisted before it
  // closes the stream. A stopped turn that skipped this re-read left the
  // banner behind a reload.
  it('re-reads the transcript when the stream closes cleanly without done', async () => {
    const props = makeProps();
    mockStream.mockImplementation(
      makeStreamFn([
        { type: 'user_message_id', messageId: 'server-user', done: false },
        { type: 'assistant_message_id', messageId: 'server-ai', done: false },
        { type: 'text', text: 'partial', done: false },
      ])
    );

    const { result } = renderWithQueryClient(props);
    const invalidateSpy = spyOn(result.current.queryClient, 'invalidateQueries');

    await act(async () => {
      await result.current.generation.handleRespond('stop me');
    });

    expect(messagesInvalidations(invalidateSpy)).toContainEqual([
      { queryKey: ['messages', 'chat-1'] },
    ]);
  });

  // The hub persists nothing for a send an external agent refuses before it starts, so a re-read
  // would replace the only copy of the refusal (and its sign-in command) with rows that hold neither.
  it('keeps the optimistic rows after an external agent that could not start', async () => {
    const props = makeProps();
    mockStream.mockImplementation(
      makeStreamFn([
        {
          type: 'error',
          error: 'The external agent turn could not be started.',
          unavailableReason: 'signed-out',
          remedy: { kind: 'sign-in', command: 'cursor-agent login' },
          done: true,
        },
      ])
    );

    const { result } = renderWithQueryClient(props);
    const invalidateSpy = spyOn(result.current.queryClient, 'invalidateQueries');

    await act(async () => {
      await result.current.generation.handleRespond('hello');
    });

    expect(messagesInvalidations(invalidateSpy)).toHaveLength(0);
  });

  // The hub also refuses a send before the stream opens, as an HTTP 409 that names the reason. It
  // stored nothing either, so the same rule holds: a re-read would swap the refusal for rows that
  // hold neither the refusal nor the user's message, and the send would vanish without a trace.
  it('keeps the optimistic rows after the hub refused the send before the stream opened', async () => {
    const props = makeProps();
    mockStream.mockImplementation(() =>
      Promise.reject(
        new ApiError({
          error: 'This agent cannot run here right now.',
          code: 'UNSUPPORTED',
          details: { unavailableReason: 'version-unsupported' },
        })
      )
    );

    const { result } = renderWithQueryClient(props);
    const invalidateSpy = spyOn(result.current.queryClient, 'invalidateQueries');

    await act(async () => {
      await result.current.generation.handleRespond('hello');
    });

    expect(
      messagesInvalidations(invalidateSpy),
      'expected no transcript re-read after a pre-stream refusal | received a re-read that replaces the refusal'
    ).toHaveLength(0);
  });

  // The hub still holds the choice the user replaced. It may allow more than the new one, so a
  // turn sent now would run with permissions the user has just taken away.
  describe('a send that waited for a runner or permission change the hub refused', () => {
    const refusedChoice = () =>
      makeProps({
        whenRunnerPersisted: jest.fn(() => Promise.resolve(false)),
        chats: {
          currentChatId: 'chat-1',
          currentChat: { id: 'chat-1', title: '2026-12-24 10:00', createdAt: 1, updatedAt: 1 },
          updateChat: jest.fn().mockResolvedValue(undefined),
        } as unknown as TextGenerationProps['chats'],
      });

    beforeEach(() => {
      setComposerDraft('chat-1', '');
    });

    it('is not sent, and leaves the text in the composer and nothing in the transcript', async () => {
      const props = refusedChoice();
      const { result } = renderWithQueryClient(props);

      let sent: boolean | undefined;
      await act(async () => {
        sent = await result.current.generation.handleRespond('delete the old builds');
      });

      const requests = mockStream.mock.calls.length;
      expect(
        requests,
        `(turn after a refused permission change): expected requests: 0 | received: ${requests}`
      ).toBe(0);
      expect(props.whenRunnerPersisted).toHaveBeenCalledWith('chat-1');
      expect(sent).toBe(false);
      expect(getComposerDraft('chat-1')).toBe('delete the old builds');
      expect(screen.getByText(en.chat.sendStoppedUnsavedChoice)).toBeInTheDocument();
      expect(result.current.generation.isGenerating).toBe(false);
      const [, shown] = props.appendOptimisticMessages.mock.calls[0] as [string, { id: string }[]];
      expect(props.removeOptimisticMessages).toHaveBeenCalledWith(
        'chat-1',
        shown.map((row) => row.id)
      );
      // Naming the chat after a message it does not hold would be wrong too.
      expect(props.chats.updateChat).not.toHaveBeenCalled();
    });

    it('stops a review the same way, without putting its label in the composer', async () => {
      const { result } = renderWithQueryClient(refusedChoice());

      await act(() => result.current.generation.handleReviewChanges());

      expect(mockReviewStream).not.toHaveBeenCalled();
      expect(getComposerDraft('chat-1')).toBe('');
      expect(screen.getByText(en.chat.sendStoppedUnsavedChoice)).toBeInTheDocument();
    });
  });

  // The composer clears on submit, and a refusal stores nothing, so a reload loses the rows too:
  // the typed text would be gone for good. The composer's own draft is where it goes back.
  describe('the text of a send refused before anything was stored', () => {
    const refusal = () =>
      new ApiError({
        error: 'This agent cannot run here right now.',
        code: 'UNSUPPORTED',
        details: { unavailableReason: 'version-unsupported', requiredVersion: '0.154.0' },
      });

    beforeEach(() => {
      setComposerDraft('chat-1', '');
    });

    it('goes back to the composer draft of that chat', async () => {
      const props = makeProps();
      mockStream.mockImplementation(() => Promise.reject(refusal()));
      const { result } = renderWithQueryClient(props);

      await act(async () => {
        await result.current.generation.handleRespond('write the migration');
      });

      expect(
        getComposerDraft('chat-1'),
        'expected the refused text back in the draft of chat-1'
      ).toBe('write the migration');
    });

    it.each<[string, ConstructorParameters<typeof ApiError>[0]]>([
      ['no usable model', { error: 'No text model available.', code: 'NO_MODEL' }],
      ['a refused attachment', { error: 'Attachment not found.', code: 'VALIDATION' }],
      ['an answer that is not JSON', null],
    ])('goes back after %s, and the refusal stays in the transcript', async (_reason, body) => {
      mockStream.mockImplementation(() => Promise.reject(new ApiError(body)));
      const { result } = renderWithQueryClient(makeProps());
      const invalidateSpy = spyOn(result.current.queryClient, 'invalidateQueries');

      let sent: boolean | undefined;
      await act(async () => {
        sent = await result.current.generation.handleRespond('write the migration');
      });

      expect({ sent, draft: getComposerDraft('chat-1') }).toEqual({
        sent: false,
        draft: 'write the migration',
      });
      expect(messagesInvalidations(invalidateSpy)).toHaveLength(0);
    });

    it('goes back when the refusal arrives as a stream chunk', async () => {
      const props = makeProps();
      mockStream.mockImplementation(
        makeStreamFn([
          {
            type: 'error',
            error: 'The external agent turn could not be started.',
            unavailableReason: 'signed-out',
            remedy: { kind: 'sign-in', command: 'codex login' },
            done: true,
          },
        ])
      );
      const { result } = renderWithQueryClient(props);

      await act(async () => {
        await result.current.generation.handleRespond('write the migration');
      });

      expect(
        getComposerDraft('chat-1'),
        'expected the refused text back in the draft of chat-1'
      ).toBe('write the migration');
    });

    // An unreachable machine and a stopping hub are both noticed after the stream opened.
    it.each([
      { error: 'The environment is not reachable.', code: 'ENVIRONMENT_UNAVAILABLE' },
      { error: 'MangoStudio is stopping, so no new reply can start.' },
    ])('goes back when the stream starts with an error (%j)', async (refused) => {
      mockStream.mockImplementation(makeStreamFn([{ type: 'error', ...refused, done: true }]));
      const { result } = renderWithQueryClient(makeProps());
      const invalidateSpy = spyOn(result.current.queryClient, 'invalidateQueries');

      let sent: boolean | undefined;
      await act(async () => {
        sent = await result.current.generation.handleRespond('write the migration');
      });

      expect({ sent, draft: getComposerDraft('chat-1') }).toEqual({
        sent: false,
        draft: 'write the migration',
      });
      expect(messagesInvalidations(invalidateSpy)).toHaveLength(0);
    });

    it('stays sent when the error comes after the message was stored', async () => {
      mockStream.mockImplementation(
        makeStreamFn([
          { type: 'user_message_id', messageId: 'server-user', done: false },
          { type: 'error', error: 'upstream error', done: true },
        ])
      );
      const { result } = renderWithQueryClient(makeProps());

      let sent: boolean | undefined;
      await act(async () => {
        sent = await result.current.generation.handleRespond('write the migration');
      });

      expect({ sent, draft: getComposerDraft('chat-1') }).toEqual({ sent: true, draft: '' });
    });

    it('goes in front of what the user has typed since', async () => {
      const props = makeProps();
      mockStream.mockImplementation(() => {
        setComposerDraft('chat-1', 'something newer');
        return Promise.reject(refusal());
      });
      const { result } = renderWithQueryClient(props);

      await act(async () => {
        await result.current.generation.handleRespond('write the migration');
      });

      expect(getComposerDraft('chat-1')).toBe('write the migration\n\nsomething newer');
    });

    it('is not restored for a send that failed for another reason', async () => {
      const props = makeProps();
      mockStream.mockImplementation(() => Promise.reject(new Error('socket hang up')));
      const { result } = renderWithQueryClient(props);

      await act(async () => {
        await result.current.generation.handleRespond('write the migration');
      });

      expect(getComposerDraft('chat-1'), 'expected an empty draft').toBe('');
    });
  });

  it('keeps the optimistic rows after a runtime refused the open at its session cap', async () => {
    const props = makeProps();
    mockStream.mockImplementation(
      makeStreamFn([
        {
          type: 'error',
          error: 'The external agent turn could not be started.',
          code: 'external_agent_capacity',
          done: true,
        },
      ])
    );

    const { result } = renderWithQueryClient(props);
    const invalidateSpy = spyOn(result.current.queryClient, 'invalidateQueries');

    await act(async () => {
      await result.current.generation.handleRespond('hello');
    });

    expect(messagesInvalidations(invalidateSpy)).toHaveLength(0);
  });

  // A review reports its refusal by throwing after the chunk, which would arm the reconcile that
  // re-reads on the next chats signal and replace the refusal card with rows that hold nothing.
  it('does not arm a transcript re-read for a review the agent could not start', async () => {
    const props = makeProps();
    const refusal = new ExternalRefusalError({
      error: 'The external agent turn could not be started.',
      unavailableReason: 'not-installed',
      remedy: { kind: 'install' },
    });
    mockReviewStream.mockImplementation(
      (
        _chatId: string,
        _request: unknown,
        onChunk: (chunk: Parameters<Parameters<typeof respondTextStream>[1]>[0]) => void
      ) => {
        onChunk({
          type: 'error',
          error: 'The external agent turn could not be started.',
          unavailableReason: 'not-installed',
          remedy: { kind: 'install' },
          done: true,
        });
        return Promise.reject(refusal);
      }
    );

    const { result } = renderWithQueryClient(props);
    const invalidateSpy = spyOn(result.current.queryClient, 'invalidateQueries');

    let rejection: unknown;
    await act(async () => {
      await result.current.generation.handleReviewChanges().catch((error: unknown) => {
        rejection = error;
      });
    });
    // The toast reads the reason off the error, so it has to arrive as thrown, not wrapped.
    expect(rejection, 'expected the refusal the stream threw | received a different error').toBe(
      refusal
    );
    await act(async () => {
      await fakeRealtime.emit(CHATS_TOPIC);
    });

    expect(messagesInvalidations(invalidateSpy)).toHaveLength(0);
  });

  it('keeps the optimistic rows after an open that failed with a runtime kind and nothing stored', async () => {
    const props = makeProps();
    mockStream.mockImplementation(
      makeStreamFn([
        {
          type: 'error',
          error: 'The external agent turn could not be started.',
          code: 'external_agent_launch_failed',
          done: true,
        },
      ])
    );

    const { result } = renderWithQueryClient(props);
    const invalidateSpy = spyOn(result.current.queryClient, 'invalidateQueries');

    await act(async () => {
      await result.current.generation.handleRespond('hello');
    });

    expect(messagesInvalidations(invalidateSpy)).toHaveLength(0);
  });

  // The refusal is stored nowhere, so the re-read an earlier dropped stream armed would replace the
  // optimistic rows that hold it with the server's rows, which hold none of it.
  it('keeps a refusal card through the re-read an earlier dropped stream armed', async () => {
    const props = makeProps();
    let call = 0;
    mockStream.mockImplementation(
      (
        _req: unknown,
        onChunk: (chunk: Parameters<Parameters<typeof respondTextStream>[1]>[0]) => void
      ) => {
        call += 1;
        if (call === 1) {
          onChunk({ type: 'user_message_id', messageId: 'server-user', done: false });
          onChunk({ type: 'assistant_message_id', messageId: 'server-ai', done: false });
          return Promise.reject(new Error('network error'));
        }
        onChunk({
          type: 'error',
          error: 'The external agent turn could not be started.',
          unavailableReason: 'not-installed',
          remedy: { kind: 'install' },
          done: true,
        });
        return Promise.resolve();
      }
    );

    const { result } = renderWithQueryClient(props);
    const queryClient = result.current.queryClient;
    // The optimistic writes land in the real cache, as the app's do.
    type Rows = {
      pages: Array<{ messages: Array<Record<string, unknown>>; nextCursor: null }>;
      pageParams: unknown[];
    };
    const cacheRows = (chatId: string) => ['messages', chatId] as const;
    (props.optimistic.appendOptimisticMessages as ReturnType<typeof jest.fn>).mockImplementation(
      (chatId: string, added: Array<Record<string, unknown>>) => {
        queryClient.setQueryData<Rows>(cacheRows(chatId), (old) => ({
          pages: [{ messages: [...(old?.pages[0]?.messages ?? []), ...added], nextCursor: null }],
          pageParams: [null],
        }));
      }
    );
    (props.optimistic.updateOptimisticMessage as ReturnType<typeof jest.fn>).mockImplementation(
      (chatId: string, id: string, updates: Record<string, unknown>) => {
        queryClient.setQueryData<Rows>(cacheRows(chatId), (old) =>
          old
            ? {
                ...old,
                pages: old.pages.map((page) => ({
                  ...page,
                  messages: page.messages.map((row) =>
                    row.id === id ? { ...row, ...updates } : row
                  ),
                })),
              }
            : old
        );
      }
    );
    // A re-read replaces the cache with what the server stores: the first turn's rows only.
    const serverRows = [
      { id: 'server-user', chatId: 'chat-1', role: 'user', text: 'first', timestamp: 1 },
      { id: 'server-ai', chatId: 'chat-1', role: 'ai', text: 'done', timestamp: 2 },
    ];
    spyOn(queryClient, 'invalidateQueries').mockImplementation((filters) => {
      const key = filters?.queryKey;
      if (Array.isArray(key) && key[0] === 'messages') {
        queryClient.setQueryData<Rows>(key, {
          pages: [{ messages: serverRows, nextCursor: null }],
          pageParams: [null],
        });
      }
      return Promise.resolve();
    });

    await act(async () => {
      await result.current.generation.handleRespond('first');
    });
    await act(async () => {
      await result.current.generation.handleRespond('second');
    });
    await act(async () => {
      await fakeRealtime.emit(CHATS_TOPIC);
    });

    const cached = queryClient.getQueryData<{
      pages: Array<{ messages: Array<{ id: string; parts?: Array<{ type: string }> }> }>;
    }>(['messages', 'chat-1']);
    const messages = cached?.pages.flatMap((page) => page.messages) ?? [];
    expect({
      persistedKept: messages.some((message) => message.id === 'server-ai'),
      refusalKept: messages.some((message) => message.parts?.some((part) => part.type === 'error')),
    }).toEqual({ persistedKept: true, refusalKept: true });
  });

  // A send that reopened its session stores its rows before it submits, so the re-read an earlier
  // dropped stream armed returns them with the notice or the refusal the live view showed. Nothing
  // is lost to the replacement, and nothing is added to the optimistic copy to protect.
  describe('after the re-read an earlier dropped stream armed', () => {
    type Rows = {
      pages: Array<{ messages: Array<Record<string, unknown>>; nextCursor: null }>;
      pageParams: unknown[];
    };

    async function secondSendThenReread(
      secondTurnChunks: Array<Parameters<Parameters<typeof respondTextStream>[1]>[0]>,
      storedSecondTurn: Record<string, unknown>
    ) {
      const props = makeProps();
      let call = 0;
      mockStream.mockImplementation(
        (
          _req: unknown,
          onChunk: (chunk: Parameters<Parameters<typeof respondTextStream>[1]>[0]) => void
        ) => {
          call += 1;
          if (call === 1) {
            onChunk({ type: 'user_message_id', messageId: 'server-user-1', done: false });
            onChunk({ type: 'assistant_message_id', messageId: 'server-ai-1', done: false });
            return Promise.reject(new Error('network error'));
          }
          for (const chunk of secondTurnChunks) onChunk(chunk);
          return Promise.resolve();
        }
      );
      const { result } = renderWithQueryClient(props);
      const queryClient = result.current.queryClient;
      const cacheRows = (chatId: string) => ['messages', chatId] as const;
      (props.optimistic.appendOptimisticMessages as ReturnType<typeof jest.fn>).mockImplementation(
        (chatId: string, added: Array<Record<string, unknown>>) => {
          queryClient.setQueryData<Rows>(cacheRows(chatId), (old) => ({
            pages: [{ messages: [...(old?.pages[0]?.messages ?? []), ...added], nextCursor: null }],
            pageParams: [null],
          }));
        }
      );
      (props.optimistic.updateOptimisticMessage as ReturnType<typeof jest.fn>).mockImplementation(
        (chatId: string, id: string, updates: Record<string, unknown>) => {
          queryClient.setQueryData<Rows>(cacheRows(chatId), (old) =>
            old
              ? {
                  ...old,
                  pages: old.pages.map((page) => ({
                    ...page,
                    messages: page.messages.map((row) =>
                      row.id === id ? { ...row, ...updates } : row
                    ),
                  })),
                }
              : old
          );
        }
      );
      const serverRows = [
        { id: 'server-user-1', chatId: 'chat-1', role: 'user', text: 'first', timestamp: 1 },
        { id: 'server-ai-1', chatId: 'chat-1', role: 'ai', text: 'done', timestamp: 2 },
        { id: 'server-user-2', chatId: 'chat-1', role: 'user', text: 'second', timestamp: 3 },
        { id: 'server-ai-2', chatId: 'chat-1', role: 'ai', timestamp: 4, ...storedSecondTurn },
      ];
      spyOn(queryClient, 'invalidateQueries').mockImplementation((filters) => {
        const key = filters?.queryKey;
        if (Array.isArray(key) && key[0] === 'messages') {
          queryClient.setQueryData<Rows>(key, {
            pages: [{ messages: serverRows, nextCursor: null }],
            pageParams: [null],
          });
        }
        return Promise.resolve();
      });

      await act(async () => {
        await result.current.generation.handleRespond('first');
      });
      await act(async () => {
        await result.current.generation.handleRespond('second');
      });
      await act(async () => {
        await fakeRealtime.emit(CHATS_TOPIC);
      });
      const cached = queryClient.getQueryData<{
        pages: Array<{
          messages: Array<{ id: string; parts?: Array<Record<string, unknown>> }>;
        }>;
      }>(['messages', 'chat-1']);
      const messages = cached?.pages.flatMap((page) => page.messages) ?? [];
      return messages.find((message) => message.id === 'server-ai-2');
    }

    it('keeps the notice of a reopened send that could not resume', async () => {
      const row = await secondSendThenReread(
        [
          { type: 'user_message_id', messageId: 'server-user-2', done: false },
          { type: 'assistant_message_id', messageId: 'server-ai-2', done: false },
          {
            type: 'external_session_started',
            sessionId: 'session-2',
            targetId: 'claude',
            resumed: false,
            conversationReset: 'nonresumable',
            done: false,
          },
          { type: 'external_text', text: 'fresh', done: false },
          { type: 'external_turn_completed', reason: 'completed', done: false },
          { type: 'done', done: true, messageId: 'server-ai-2' },
        ],
        {
          text: 'fresh',
          parts: [
            {
              type: 'external_turn',
              sessionId: 'session-2',
              conversationReset: 'nonresumable',
            },
          ],
        }
      );

      expect(
        row?.parts?.find((part) => part.type === 'external_turn')?.conversationReset,
        'expected the retried turn to keep conversationReset: nonresumable after the re-read'
      ).toBe('nonresumable');
    });

    it('keeps the refusal card of a reopened send whose reopen was refused', async () => {
      const row = await secondSendThenReread(
        [
          { type: 'user_message_id', messageId: 'server-user-2', done: false },
          { type: 'assistant_message_id', messageId: 'server-ai-2', done: false },
          {
            type: 'external_error',
            error: { code: 'external_agent_signed_out', message: 'signed out' },
            unavailableReason: 'signed-out',
            done: false,
          },
          { type: 'external_turn_completed', reason: 'vendor-error', done: false },
          { type: 'done', done: true, messageId: 'server-ai-2' },
        ],
        {
          parts: [
            {
              type: 'external_turn',
              sessionId: 'session-1',
              unavailableReason: 'signed-out',
              error: { code: 'external_agent_signed_out', message: 'signed out' },
            },
          ],
        }
      );

      expect(
        row?.parts?.find((part) => part.type === 'external_turn')?.unavailableReason,
        'expected the stored turn to keep unavailableReason: signed-out after the re-read'
      ).toBe('signed-out');
    });
  });

  it('still re-reads after a terminal error chunk that names no reason', async () => {
    const props = makeProps();
    mockStream.mockImplementation(
      makeStreamFn([
        { type: 'user_message_id', messageId: 'server-user', done: false },
        { type: 'error', error: 'provider exploded', done: true },
      ])
    );

    const { result } = renderWithQueryClient(props);
    const invalidateSpy = spyOn(result.current.queryClient, 'invalidateQueries');

    await act(async () => {
      await result.current.generation.handleRespond('hello');
    });

    expect(messagesInvalidations(invalidateSpy)).toContainEqual([
      { queryKey: ['messages', 'chat-1'] },
    ]);
  });

  it('does not re-read after a turn that ended in done with known ids', async () => {
    const props = makeProps();
    mockStream.mockImplementation(
      makeStreamFn([
        { type: 'user_message_id', messageId: 'server-user', done: false },
        { type: 'assistant_message_id', messageId: 'server-ai', done: false },
        { type: 'done', done: true, messageId: 'server-ai', generationTime: '0.5s' },
      ])
    );

    const { result } = renderWithQueryClient(props);
    const invalidateSpy = spyOn(result.current.queryClient, 'invalidateQueries');

    await act(async () => {
      await result.current.generation.handleRespond('ping');
    });

    expect(messagesInvalidations(invalidateSpy)).toHaveLength(0);
  });

  // A dropped socket leaves the server mid-unwind: it learns the reader is gone
  // at its next write, which can be a whole tool call away. An immediate
  // re-read would replace the terminal error row with a persisted row still at
  // `isGenerating`. The chats publish every finalizer sends is what says the
  // persisted row is now the truth.
  it('reconciles a thrown stream on the chats signal, not immediately', async () => {
    const props = makeProps();
    mockStream.mockImplementation(
      (
        _req: unknown,
        onChunk: (chunk: Parameters<Parameters<typeof respondTextStream>[1]>[0]) => void
      ) => {
        onChunk({ type: 'user_message_id', messageId: 'server-user', done: false });
        onChunk({ type: 'assistant_message_id', messageId: 'server-ai', done: false });
        return Promise.reject(new Error('network error'));
      }
    );

    const { result } = renderWithQueryClient(props);
    const invalidateSpy = spyOn(result.current.queryClient, 'invalidateQueries');

    await act(async () => {
      await result.current.generation.handleRespond('draw');
    });

    expect(messagesInvalidations(invalidateSpy)).toHaveLength(0);

    await act(async () => {
      await fakeRealtime.emit(CHATS_TOPIC);
    });

    expect(messagesInvalidations(invalidateSpy)).toContainEqual([
      { queryKey: ['messages', 'chat-1'] },
    ]);
  });

  // The server can persist and publish before the client notices its own read
  // has died — the gate discards that signal because the controller ref is
  // still installed. If nothing remembers it, the read's own `finally` arms a
  // reconcile that waits for a second signal which, absent an unrelated turn
  // or a reconnect, never comes.
  it('redeems a signal that arrived mid-read once the stream throws', async () => {
    const props = makeProps();
    let rejectStream!: (error: Error) => void;
    const streamGate = new Promise<void>((_resolve, reject) => {
      rejectStream = reject;
    });
    mockStream.mockImplementation(
      (
        _req: unknown,
        onChunk: (chunk: Parameters<Parameters<typeof respondTextStream>[1]>[0]) => void
      ) => {
        onChunk({ type: 'user_message_id', messageId: 'server-user', done: false });
        onChunk({ type: 'assistant_message_id', messageId: 'server-ai', done: false });
        return streamGate;
      }
    );

    const { result } = renderWithQueryClient(props);
    const invalidateSpy = spyOn(result.current.queryClient, 'invalidateQueries');

    let turn!: Promise<boolean>;
    await act(async () => {
      turn = result.current.generation.handleRespond('draw');
      await Promise.resolve();
    });

    // Mid-read: the finalize signal arrives while the controller ref is still
    // installed, so the gate defers it instead of reconciling right away.
    await act(async () => {
      await fakeRealtime.emit(CHATS_TOPIC);
    });
    expect(messagesInvalidations(invalidateSpy)).toHaveLength(0);

    // The read dies without ever hearing a completion event. No further
    // signal fires — the deferred one from mid-read must be redeemed here.
    await act(async () => {
      rejectStream(new Error('network error'));
      await turn;
    });

    expect(messagesInvalidations(invalidateSpy)).toContainEqual([
      { queryKey: ['messages', 'chat-1'] },
    ]);
  });

  // The chats topic is user-scoped: a reconnect ack or a turn finishing in
  // another chat lands on the same handler. If any signal consumed the pending
  // reconcile, one that fires while the server is still unwinding would clear
  // it, refetch a row still at `isGenerating`, and pin the transcript on
  // "working" with no later signal left to heal it.
  it('keeps the reconcile armed while the re-read still shows the row generating', async () => {
    const props = makeProps();
    mockStream.mockImplementation(
      (
        _req: unknown,
        onChunk: (chunk: Parameters<Parameters<typeof respondTextStream>[1]>[0]) => void
      ) => {
        onChunk({ type: 'user_message_id', messageId: 'server-user', done: false });
        onChunk({ type: 'assistant_message_id', messageId: 'server-ai', done: false });
        return Promise.reject(new Error('network error'));
      }
    );

    const { result } = renderWithQueryClient(props);
    const invalidateSpy = spyOn(result.current.queryClient, 'invalidateQueries');

    await act(async () => {
      await result.current.generation.handleRespond('draw');
    });

    // The server is still mid-unwind: its persisted row still says generating.
    result.current.queryClient.setQueryData(['messages', 'chat-1'], {
      pages: [{ messages: [{ id: 'server-ai', isGenerating: true }], nextCursor: null }],
      pageParams: [null],
    });
    await act(async () => {
      await fakeRealtime.emit(CHATS_TOPIC);
    });
    expect(messagesInvalidations(invalidateSpy)).toHaveLength(1);

    // The finalize lands; the next signal must still find the reconcile armed.
    result.current.queryClient.setQueryData(['messages', 'chat-1'], {
      pages: [{ messages: [{ id: 'server-ai', isGenerating: false }], nextCursor: null }],
      pageParams: [null],
    });
    await act(async () => {
      await fakeRealtime.emit(CHATS_TOPIC);
    });
    expect(messagesInvalidations(invalidateSpy)).toHaveLength(2);

    // Settled: a later signal has nothing left to reconcile.
    await act(async () => {
      await fakeRealtime.emit(CHATS_TOPIC);
    });
    expect(messagesInvalidations(invalidateSpy)).toHaveLength(2);
  });

  // `invalidateQueries` writes whatever the server currently has before the
  // settled check runs. If the server is mid-unwind that write is a row still
  // at `isGenerating: true`, landing straight over a terminal optimistic row
  // the client already painted (the error state a dropped socket produces).
  // The reconcile must restore that terminal snapshot rather than leave the
  // mid-unwind write on screen.
  it('restores the terminal optimistic row when a mid-unwind refetch is not settled', async () => {
    const props = makeProps();
    mockStream.mockImplementation(
      (
        _req: unknown,
        onChunk: (chunk: Parameters<Parameters<typeof respondTextStream>[1]>[0]) => void
      ) => {
        onChunk({ type: 'user_message_id', messageId: 'server-user', done: false });
        onChunk({ type: 'assistant_message_id', messageId: 'server-ai', done: false });
        return Promise.reject(new Error('network error'));
      }
    );

    type MessagesQueryData = {
      pages: Array<{ messages: Array<{ id: string; isGenerating?: boolean; error?: string }> }>;
      pageParams: Array<string | null>;
    };

    const { result } = renderWithQueryClient(props);
    const queryKey = ['messages', 'chat-1'];
    const terminalSnapshot: MessagesQueryData = {
      pages: [{ messages: [{ id: 'server-ai', isGenerating: false, error: 'network error' }] }],
      pageParams: [null],
    };

    await act(async () => {
      await result.current.generation.handleRespond('draw');
    });

    // The client already settled the row locally; the server is still
    // mid-unwind and would answer the refetch with `isGenerating: true`.
    result.current.queryClient.setQueryData<MessagesQueryData>(queryKey, terminalSnapshot);
    spyOn(result.current.queryClient, 'invalidateQueries').mockImplementation(
      (filters?: { queryKey?: unknown }) => {
        if (Array.isArray(filters?.queryKey) && filters.queryKey[0] === 'messages') {
          result.current.queryClient.setQueryData<MessagesQueryData>(queryKey, {
            pages: [{ messages: [{ id: 'server-ai', isGenerating: true }] }],
            pageParams: [null],
          });
        }
        return Promise.resolve();
      }
    );

    await act(async () => {
      await fakeRealtime.emit(CHATS_TOPIC);
    });

    expect(result.current.queryClient.getQueryData<MessagesQueryData>(queryKey)).toEqual(
      terminalSnapshot
    );
  });

  // A vendor turn record outlives `isGenerating` — it is the second piece of
  // evidence `isRunning` consults — so a reader torn down before the vendor's
  // terminal chunk must seal it locally or the row reads as working forever.
  it('seals a still-active external turn record when the stream throws', async () => {
    const props = makeProps();
    mockStream.mockImplementation(
      (
        _req: unknown,
        onChunk: (chunk: Parameters<Parameters<typeof respondTextStream>[1]>[0]) => void
      ) => {
        onChunk({ type: 'assistant_message_id', messageId: 'server-ai', done: false });
        onChunk({
          type: 'external_session_started',
          sessionId: 'session-1',
          targetId: 'codex',
          resumed: false,
          done: false,
        });
        return Promise.reject(new Error('network error'));
      }
    );

    const { result } = renderWithQueryClient(props);

    await act(async () => {
      await result.current.generation.handleRespond('review this');
    });

    const calls = props.updateOptimisticMessage.mock.calls as Array<
      [string, string, Partial<{ parts: MessagePart[]; isGenerating: boolean }>]
    >;
    const finalCall = [...calls].reverse().find(([, , update]) => update.isGenerating === false);
    if (!finalCall) throw new Error('expected a terminal update');
    const turnRecord = (finalCall[2].parts ?? []).find((part) => part.type === 'external_turn');
    expect(turnRecord).toMatchObject({
      type: 'external_turn',
      status: 'terminal',
      terminalReason: 'runtime-disconnected',
    });
  });

  // The gate must defer, not drop: a signal that lands while the next turn is
  // still streaming would otherwise be the last one, and the reconcile the
  // thrown turn armed would wait forever.
  it('holds a pending reconcile through a live stream and settles it at turn end', async () => {
    const props = makeProps();
    mockStream.mockImplementationOnce(
      (
        _req: unknown,
        onChunk: (chunk: Parameters<Parameters<typeof respondTextStream>[1]>[0]) => void
      ) => {
        onChunk({ type: 'user_message_id', messageId: 'server-user-1', done: false });
        onChunk({ type: 'assistant_message_id', messageId: 'server-ai-1', done: false });
        return Promise.reject(new Error('network error'));
      }
    );

    const { result } = renderWithQueryClient(props);
    const invalidateSpy = spyOn(result.current.queryClient, 'invalidateQueries');

    await act(async () => {
      await result.current.generation.handleRespond('draw');
    });
    expect(messagesInvalidations(invalidateSpy)).toHaveLength(0);

    const secondTurnGate = createDeferred<void>();
    mockStream.mockImplementationOnce(
      async (
        _req: unknown,
        onChunk: (chunk: Parameters<Parameters<typeof respondTextStream>[1]>[0]) => void
      ) => {
        onChunk({ type: 'user_message_id', messageId: 'server-user-2', done: false });
        onChunk({ type: 'assistant_message_id', messageId: 'server-ai-2', done: false });
        await secondTurnGate.promise;
        onChunk({ type: 'done', done: true, messageId: 'server-ai-2', generationTime: '0.5s' });
      }
    );

    let secondTurn!: Promise<boolean>;
    await act(async () => {
      secondTurn = result.current.generation.handleRespond('again');
      await Promise.resolve();
    });

    // Mid-stream: the signal must not clobber the optimistic state being built.
    await act(async () => {
      await fakeRealtime.emit(CHATS_TOPIC);
    });
    expect(messagesInvalidations(invalidateSpy)).toHaveLength(0);

    await act(async () => {
      secondTurnGate.resolve();
      await secondTurn;
    });

    expect(messagesInvalidations(invalidateSpy)).toContainEqual([
      { queryKey: ['messages', 'chat-1'] },
    ]);
  });
});

describe('useTextGeneration — a catalog that has not answered yet', () => {
  beforeEach(() => {
    mockStream.mockReset();
    mockGenerateChatTitle.mockReset();
  });

  it('refuses a MangoStudio turn while the model is still resolving', async () => {
    const props = makeProps({ isModelResolving: true, getActiveModel: () => '' });
    mockStream.mockImplementation(makeStreamFn([{ type: 'done', done: true }]));

    const { result } = renderHook(() => useTextGeneration(props));
    await act(async () => {
      await result.current.handleRespond('sent before the catalog');
    });

    const streams = mockStream.mock.calls.length;
    expect(
      streams,
      `expected turn streams opened with an unresolved model: 0 | received: ${streams}`
    ).toBe(0);
    expect(result.current.isGenerating).toBe(false);
  });

  it('lets an external runner turn through, since it never reads the catalog', async () => {
    const props = makeProps({
      isModelResolving: true,
      getActiveModel: () => '',
      getExternalRunnerTargetId: () => 'codex',
    });
    mockStream.mockImplementation(makeStreamFn([{ type: 'done', done: true }]));

    const { result } = renderHook(() => useTextGeneration(props));
    await act(async () => {
      await result.current.handleRespond('sent to the vendor');
    });

    await waitFor(() => expect(result.current.isGenerating).toBe(false));
    expect(mockStream.mock.calls.length, 'expected the external turn to open its stream').toBe(1);
  });
});
