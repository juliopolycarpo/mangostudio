/**
 * A promise-shaped bridge between a refused send and the dialog that asks.
 *
 * The refusal arrives in the middle of a send: the server answers 403 before a
 * byte of the stream, so the composer has already cleared and the optimistic
 * messages are already on screen. Asking the user to type their prompt again
 * would be the wrong price for a decision they were never offered, so the send
 * awaits an answer here and retries once, and the dialog only has to resolve a
 * boolean.
 *
 * Deliberately not a React context. The asker is a hook deep in the generation
 * path and the renderer is a component in the authenticated layout; a context
 * would make every caller thread a prop through for one dialog that exists at
 * most once at a time. A single pending request is enough: two chats refused at
 * once is rare, and the second send just reports its refusal.
 */

export interface ConsentPrompt<Request extends object> {
  /**
   * Asks the user, resolving `true` only once their consent is recorded.
   *
   * A second request while one is open resolves `false` rather than queueing:
   * the dialog is modal and the send that raised it is already waiting, so a
   * queue would hold a turn open behind a decision about a different one.
   */
  readonly prompt: (request: Request) => Promise<boolean>;
  /**
   * Subscribes the dialog. Returns the unsubscribe.
   *
   * Losing the last subscriber settles the open request as declined, because at
   * that point nobody can answer it. The bridge outlives every component that
   * uses it, and the one that unmounts it is the authenticated layout: when a
   * session expires mid-dialog, a surviving request would be handed straight to
   * the next account's gate on sign-in, showing them the previous user's request
   * in a dialog whose consent is not theirs to give. Declining is also the right
   * answer for the send still awaiting it: it re-throws the refusal instead of
   * hanging forever.
   */
  readonly subscribe: (listener: (pending: Request | null) => void) => () => void;
  /** Answers the open prompt. A no-op when nothing is waiting. */
  readonly settle: (granted: boolean) => void;
}

/**
 * Creates one bridge, with its own pending request and subscribers. Call it once
 * per kind of consent, at module level.
 *
 * @example
 * const trust = createConsentPrompt<TrustRequest>();
 * const granted = await trust.prompt({ workspacePath: '/srv/projects/mango' });
 */
export function createConsentPrompt<Request extends object>(): ConsentPrompt<Request> {
  let pending: {
    readonly request: Request;
    readonly resolve: (granted: boolean) => void;
  } | null = null;
  const listeners = new Set<(pending: Request | null) => void>();

  const publish = () => {
    const current = pending?.request ?? null;
    for (const listener of [...listeners]) listener(current);
  };

  const settle = (granted: boolean) => {
    if (!pending) return;
    const { resolve } = pending;
    pending = null;
    publish();
    resolve(granted);
  };

  return {
    prompt: (request) => {
      if (pending) return Promise.resolve(false);
      return new Promise<boolean>((resolve) => {
        pending = { request, resolve };
        publish();
      });
    },
    subscribe: (listener) => {
      listeners.add(listener);
      listener(pending?.request ?? null);
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) settle(false);
      };
    },
    settle,
  };
}
