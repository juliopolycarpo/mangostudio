import { afterEach, beforeEach, describe, expect, it, jest } from 'bun:test';

import { startMcpCallDeadline } from '../../../../src/services/mcp/call-deadline';

const limits = { callMs: 1_000, formMs: 10_000, label: 'docs/search' };

describe('the deadline of an MCP tool call', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('does not run while a form is open, and starts again in full after the last one', () => {
    const deadline = startMcpCallDeadline(limits);
    jest.advanceTimersByTime(900);
    deadline.formOpened();
    deadline.formOpened();
    jest.advanceTimersByTime(5_000);
    deadline.formClosed();
    jest.advanceTimersByTime(3_000);
    expect(deadline.signal.aborted, 'one form is still open: expected no timeout').toBe(false);
    deadline.formClosed();
    jest.advanceTimersByTime(999);
    expect(deadline.signal.aborted, 'within the limit again: expected no timeout').toBe(false);
    jest.advanceTimersByTime(1);
    expect(deadline.signal.aborted, 'limit passed with no form: expected a timeout').toBe(true);
    deadline.dispose();
  });

  it('ends a call whose forms add up to the form limit, and says so', async () => {
    const deadline = startMcpCallDeadline(limits);
    const call = deadline.bound(new Promise(() => undefined));
    deadline.formOpened();
    jest.advanceTimersByTime(6_000);
    deadline.formClosed();
    deadline.formOpened();
    jest.advanceTimersByTime(4_000);
    await expect(call).rejects.toThrow(
      'MCP tool call "docs/search" timed out: its forms had no answer within 10000ms'
    );
    expect(deadline.signal.aborted).toBe(true);
  });

  it('leaves a settled call alone', async () => {
    const deadline = startMcpCallDeadline(limits);
    await expect(deadline.bound(Promise.resolve('done'))).resolves.toBe('done');
    deadline.dispose();
    jest.advanceTimersByTime(5_000);
    expect(deadline.signal.aborted).toBe(false);
  });
});
