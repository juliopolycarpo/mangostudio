import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { AccountGate } from '../../../src/components/layout/AccountGate';
import {
  getComposerDraft,
  resetComposerDraftsForTest,
  setComposerDraft,
} from '../../../src/features/chat/lib/composer-draft-store';
import { readPromptHistory, recordPrompt } from '../../../src/features/chat/lib/prompt-history';
import { resetTabAccountForTest } from '../../../src/lib/tab-account';
import { render, screen } from '../../support/harness/render';

/** Records reloads and, like a browser, starts the page's modules over. */
function fakePageReload() {
  const calls = { count: 0 };
  return {
    calls,
    reload: () => {
      calls.count += 1;
      resetTabAccountForTest();
      resetComposerDraftsForTest();
    },
  };
}

/** Stands in for the app: records whose session it was rendered under. */
function RenderedFor({ userId, log }: { readonly userId: string; readonly log: string[] }) {
  log.push(`${userId}:${getComposerDraft(null)}`);
  return <p>app</p>;
}

describe('AccountGate', () => {
  it('reloads instead of rendering when another account signs in, and drops the drafts', () => {
    const page = fakePageReload();
    const log: string[] = [];
    const app = (userId: string | undefined) => (
      <AccountGate userId={userId} reloadPage={page.reload}>
        {userId ? <RenderedFor userId={userId} log={log} /> : <p>login</p>}
      </AccountGate>
    );

    const view = render(app('ana'));
    setComposerDraft(null, 'ana wrote this');
    recordPrompt(null, 'ana sent this');
    view.rerender(app(undefined));
    expect(screen.getByText('login')).toBeInTheDocument();

    view.rerender(app('bia'));
    expect(page.calls.count, 'page reloads after the account changed').toBe(1);
    expect(
      log.filter((entry) => entry.startsWith('bia')),
      'renders for bia in the page that held ana'
    ).toEqual([]);
    expect(screen.getByTestId('startup-spinner')).toBeInTheDocument();

    view.unmount();
    render(app('bia'));
    expect(page.calls.count, 'page reloads once the page is fresh').toBe(1);
    expect(log.at(-1), 'what bia finds in the composer').toBe('bia:');
    expect(readPromptHistory(null), 'prompts bia can recall').toEqual([]);
  });

  it('keeps the draft when the session refreshes, expires, and returns for the same user', () => {
    const page = fakePageReload();
    const app = (userId: string | undefined) => (
      <AccountGate userId={userId} reloadPage={page.reload}>
        <p>app</p>
      </AccountGate>
    );

    const view = render(app('ana'));
    setComposerDraft('chat-1', 'half written');
    view.rerender(app('ana'));
    view.rerender(app(undefined));
    view.rerender(app('ana'));
    expect(page.calls.count, 'page reloads for one user').toBe(0);
    expect(getComposerDraft('chat-1'), 'draft in the same page').toBe('half written');

    // The user also reloads the page between the two sign-ins.
    view.unmount();
    page.reload();
    render(app('ana'));
    expect(getComposerDraft('chat-1'), 'draft after a page load').toBe('half written');
  });

  it('drops drafts left in storage when another user signs in on a fresh page', () => {
    const page = fakePageReload();
    const first = render(<AccountGate userId="ana">app</AccountGate>);
    setComposerDraft(null, 'ana wrote this');
    first.unmount();
    page.reload();

    render(
      <AccountGate userId="bia" reloadPage={page.reload}>
        app
      </AccountGate>
    );
    expect(page.calls.count, 'page reloads (the one above only)').toBe(1);
    expect(getComposerDraft(null), 'draft bia finds').toBe('');
  });

  it('wraps the router, so no route renders outside it', () => {
    // `main.tsx` mounts the app as it is imported, so its wiring is read instead.
    const main = readFileSync(join(import.meta.dir, '../../../src/main.tsx'), 'utf8');
    expect(main).toMatch(
      /<AccountGate userId=\{session\?\.user\?\.id\}>\s*<RouterProvider[\s\S]*<\/AccountGate>/
    );
  });
});
