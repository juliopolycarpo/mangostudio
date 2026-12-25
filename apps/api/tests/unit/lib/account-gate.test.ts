import { describe, expect, it } from 'bun:test';

import {
  AccountClosedError,
  accountWorkEnds,
  beginAccountWork,
  closeAccount,
  hasAccountWork,
  isAccountClosed,
} from '../../../src/lib/account-gate';

describe('the account gate', () => {
  it('is closed once at a time and starts no work until it opens again', () => {
    const reopen = closeAccount('gate-user');

    expect(closeAccount('gate-user')).toBeNull();
    expect(() => beginAccountWork('gate-user')).toThrow(AccountClosedError);
    expect(isAccountClosed('gate-other')).toBe(false);

    reopen?.();
    beginAccountWork('gate-user')();
    expect(hasAccountWork('gate-user')).toBe(false);
  });

  it('waits for the work of one account, but not for the work it is told to ignore', async () => {
    const own = {};
    const endOwn = beginAccountWork('gate-user', own);
    const endOther = beginAccountWork('gate-user');

    expect(await accountWorkEnds('gate-user', 0, own)).toBe(false);
    const ended = accountWorkEnds('gate-user', 10_000, own);
    endOther();
    expect(await ended).toBe(true);
    expect(hasAccountWork('gate-user')).toBe(true);
    endOwn();
  });
});
