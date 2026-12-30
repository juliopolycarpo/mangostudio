import { expect, it } from 'bun:test';

import { closeAccount } from '../../../src/lib/account-gate';
import { createBrowserSocketHandshake } from '../../../src/plugins/browser-socket-handshake';
import { fixtureBrowserSession } from '../../support/browser-session-fixture';

it('opens no socket for an account that is being deleted', async () => {
  const session = fixtureBrowserSession('closing-user');
  const handshake = createBrowserSocketHandshake({
    resolveSession: () => Promise.resolve(session),
  });
  const reopen = closeAccount('closing-user');

  try {
    expect(await handshake(new Headers())).toEqual({ session: null, rejection: 'unauthorized' });
  } finally {
    reopen?.();
  }
  expect(await handshake(new Headers())).toEqual({ session, rejection: null });
});
