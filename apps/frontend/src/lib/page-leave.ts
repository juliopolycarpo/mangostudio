import { useEffect, useLayoutEffect, useRef } from 'react';
import { flushSync } from 'react-dom';

/**
 * Work that must happen when the user leaves: on unmount (a navigation, Back) and
 * on `pagehide` (a reload, a closed tab), where no effect cleanup ever runs.
 */
function useOnLeave(run: () => void, phase: 'commit' | 'send'): void {
  // Through a ref, so the effect subscribes once and its cleanup means "leaving".
  const runRef = useRef(run);
  runRef.current = run;
  // A field commits in a layout cleanup and in the capture listener, so it runs
  // before the cleanup or listener that sends what it committed.
  const commit = phase === 'commit';
  useEffect(() => {
    // Synchronous, so the state a field just committed is rendered before the senders run.
    const onPageHide = () => (commit ? flushSync(() => runRef.current()) : runRef.current());
    window.addEventListener('pagehide', onPageHide, commit);
    return () => {
      window.removeEventListener('pagehide', onPageHide, commit);
      if (!commit) runRef.current();
    };
  }, [commit]);
}

/**
 * Commit a field's draft when the user leaves without blurring it.
 *
 * @example
 * useCommitOnLeave(commit);
 */
export function useCommitOnLeave(commit: () => void): void {
  const commitRef = useRef(commit);
  commitRef.current = commit;
  useLayoutEffect(() => () => commitRef.current(), []);
  useOnLeave(commit, 'commit');
}

/**
 * Send what is still waiting out an autosave pause when the user leaves.
 *
 * @example
 * useSendOnLeave(flushPendingSave);
 */
export function useSendOnLeave(send: () => void): void {
  useOnLeave(send, 'send');
}

/** Past this a `keepalive` request is refused: browsers allow 64 KiB in flight. */
const KEEPALIVE_BODY_LIMIT = 60_000;

/**
 * Request options for a save that must outlive the page that sent it.
 *
 * @example
 * client.api.settings.app.put(patch, { fetch: keepaliveFor(patch) });
 */
export function keepaliveFor(body: unknown): { keepalive: boolean } {
  const bytes = new TextEncoder().encode(JSON.stringify(body)).length;
  return { keepalive: bytes < KEEPALIVE_BODY_LIMIT };
}
