/**
 * The suite-wide `bun test` setup: jest-dom matchers, DOM observer stubs, and
 * per-test cleanup.
 *
 * Loaded as the second `[test] preload` entry, after `dom-setup.ts` has set
 * the window's URL. Everything that touches the DOM belongs here,
 * not there.
 *
 * The global `@/lib/auth-client` stub is not here either: it is a
 * `tsconfig.test.json` `paths` entry pointing at `auth-client-stub.ts`, so it
 * stays resolver-level instead of mutating a module graph that `bun test`
 * shares across files.
 */

import { afterEach, expect } from 'bun:test';

import * as matchers from '@testing-library/jest-dom/matchers';
import { cleanup, configure } from '@testing-library/react';

import { resetThinkingBlockStateForTest } from '../../../src/features/chat/components/ThinkingBlock';
import { resetComposerDraftsForTest } from '../../../src/features/chat/lib/composer-draft-store';
import { resetTabAccountForTest } from '../../../src/lib/tab-account';
import { resetUnsentDraftsForTest } from '../../../src/lib/unsent-drafts';
import { restoreClipboard } from '../harness/clipboard';
import { restoreRealTimers } from '../harness/timers';
import { resetTestSession } from './auth-client-stub';

expect.extend(matchers);

// `findBy*` and `waitFor` give up after 1 s by default. The first render of a whole page took
// 1.7 s on a loaded macOS runner. The limit costs passing tests nothing, and it stays below the
// lane's 15 s so that a wait that fails still prints the DOM.
configure({ asyncUtilTimeout: 5_000 });

/**
 * `src/lib/api-base-url.ts` reads `process.env.MANGO_API_URL` as a bare member
 * access, which the bundler replaces with a literal — but under `bun test`
 * nothing bundles, so the read hits the real environment. A developer or CI
 * machine that exports the variable would silently repoint every request away
 * from the happy-dom origin, past every `createFetchScenario()` key and into
 * `unreachableFetch` below.
 *
 * Both names are unset: the deprecated `VITE_API_URL` alias is resolved in
 * `build.ts` rather than here, but a machine that still exports it would repoint
 * a real build, and leaving it set while the suite runs invites the confusion of
 * a passing test beside a differently-configured build.
 *
 * The tests that cover the variable set and delete it themselves, per test.
 */
delete process.env.MANGO_API_URL;
delete process.env.VITE_API_URL;

/**
 * The runtime half of the same override. `/config.js` is a real script tag in a
 * served bundle, but nothing loads it here, so anything left on `window` came
 * from a test that set it — and it outranks the build-time value, so a leak
 * would repoint every later file in the same module graph.
 */
delete (globalThis as { window?: Window }).window?.__MANGO_CONFIG__;

/**
 * The frontend suite never talks to a real server, so `fetch` starts out unable
 * to.
 *
 * happy-dom runs at `http://localhost:3001/`, which is where the API
 * actually listens in dev, so a relative request from a component that no
 * scenario answered resolves to a live address and opens a socket. Those land
 * late — measured: a run of nine files printed `connect ECONNREFUSED
 * 127.0.0.1:3001` under two files that issue no requests at all, because the
 * connection attempt outlived the file that started it and Bun attributed the
 * rejection to whichever file was running. Green counts, an error block, and a
 * stack pointing at the wrong test.
 *
 * Rejecting immediately keeps the failure inside the promise chain that made
 * the request, where React Query's error handling still sees it, and names the
 * request that had no double.
 */
function unreachableFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
  const url = input instanceof Request ? input.url : String(input);
  return Promise.reject(
    new Error(
      `[bun.setup] ${method.toUpperCase()} ${url} had no test double. Frontend tests do not reach the network — register the response with createFetchScenario().`
    )
  );
}

globalThis.fetch = unreachableFetch as unknown as typeof fetch;

class ResizeObserverMock {
  observe() {
    // noop – the layout it would report is never asserted on
  }
  unobserve() {
    // noop
  }
  disconnect() {
    // noop
  }
}

class IntersectionObserverMock {
  readonly root: Element | Document | null = null;
  readonly rootMargin = '';
  readonly thresholds: readonly number[] = [];

  observe() {
    // noop – the layout it would report is never asserted on
  }
  unobserve() {
    // noop
  }
  disconnect() {
    // noop
  }
  takeRecords(): IntersectionObserverEntry[] {
    return [];
  }
}

globalThis.matchMedia =
  globalThis.matchMedia ||
  (() => ({
    matches: false,
    media: '',
    onchange: null,
    addListener: () => undefined,
    removeListener: () => undefined,
    addEventListener: () => undefined as undefined,
    removeEventListener: () => undefined as undefined,
    dispatchEvent: () => false,
  }));

globalThis.ResizeObserver = ResizeObserverMock;
globalThis.IntersectionObserver =
  IntersectionObserverMock as unknown as typeof IntersectionObserver;

// `bun test` never auto-registers testing-library's `cleanup`; without it a
// second render in the same file finds the first one's DOM.
afterEach(async () => {
  // Before cleanup: a test that failed mid-assertion must not strand fake
  // timers (and the React Query batch queued behind them) into the next test.
  await restoreRealTimers();
  cleanup();
  resetTestSession();
  // `navigator.clipboard` is a readonly getter under happy-dom, so a test that
  // substitutes it does so with a property descriptor — and one left in place
  // is the clipboard every later test in the file gets.
  restoreClipboard();
  // Same reason `fetch` is put back below: the runtime override outranks the
  // build-time one, so a test that sets it and does not clean up repoints
  // `getApiBaseUrl()` for every later test in the file. Deleting it at preload
  // only covers the first.
  delete (globalThis as { window?: Window }).window?.__MANGO_CONFIG__;
  // A file that swapped `fetch` and did not put it back cannot poison the next
  // one in the shared process.
  globalThis.fetch = unreachableFetch as unknown as typeof fetch;
  // Composer drafts and prompt history are module-level and session-scoped by
  // design, so they outlive `cleanup()`: without this, text typed into one
  // test's composer is still there when the next one mounts a fresh composer.
  resetComposerDraftsForTest();
  // And for what was typed into a form that unmounts.
  resetUnsentDraftsForTest();
  // Same story for a thought's expansion and its measured elapsed time, which
  // have to survive a virtualized row unmounting mid-stream.
  resetThinkingBlockStateForTest();
  // And for the account the page belongs to.
  resetTabAccountForTest();
  sessionStorage.clear();
});
