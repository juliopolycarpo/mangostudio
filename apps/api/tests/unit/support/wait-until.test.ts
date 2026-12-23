import { describe, expect, it, setSystemTime, spyOn } from 'bun:test';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { removeFixtureDirSync } from '../../support/remove-fixture-dir';
import { waitUntil } from '../../support/wait-until';

class FakeCondition {
  checks = 0;

  constructor(private readonly readyAfterChecks: number) {}

  matches = (): boolean => {
    this.checks += 1;
    return this.checks >= this.readyAfterChecks;
  };

  describe = (): string => `observed ${this.checks} readiness checks`;
}

class FakePidPublisher {
  readonly observations: string[] = [];

  constructor(private readonly path: string) {
    writeFileSync(path, '');
  }

  hasCompleteMarker = (): boolean => {
    const marker = readFileSync(this.path, 'utf8');
    this.observations.push(marker);
    if (this.observations.length > 3) {
      throw new Error(
        `expected a complete PID marker within 3 polls | received: ${JSON.stringify(marker)}`
      );
    }
    if (marker === '') writeFileSync(this.path, '123');
    if (marker === '123') writeFileSync(this.path, '12345\n');
    return /^[1-9]\d*\n$/.test(marker);
  };
}

describe('waitUntil', () => {
  it('resolves an immediately satisfied condition without a timeout budget', async () => {
    const condition = new FakeCondition(1);

    await waitUntil(condition.matches, 'immediate readiness', 0);

    expect(condition.checks).toBe(1);
  });

  it('polls until a delayed condition holds', async () => {
    const condition = new FakeCondition(3);

    await waitUntil(condition.matches, 'delayed readiness', 200);

    expect(condition.checks).toBe(3);
  });

  it('awaits an async condition on every poll', async () => {
    const condition = new FakeCondition(3);

    await waitUntil(() => Promise.resolve(condition.matches()), 'an async readiness check', 200);

    expect(condition.checks).toBe(3);
  });

  it('keeps polling past a first slow check instead of spending a poll budget', async () => {
    // A check that takes longer than the whole poll interval must not shorten the
    // wait: the deadline is the wall clock, so the second poll still happens.
    let checks = 0;
    const slowThenReady = async (): Promise<boolean> => {
      checks += 1;
      await Bun.sleep(60);
      return checks >= 2;
    };

    await waitUntil(slowThenReady, 'a check that outlasts the poll interval', 5_000);

    expect(checks).toBe(2);
  });

  it('keeps its deadline when the test moves the system time past it', async () => {
    let checks = 0;
    const jumpThenReady = (): boolean => {
      checks += 1;
      if (checks === 1) setSystemTime(new Date(Date.now() + 60_000));
      return checks >= 3;
    };
    try {
      await waitUntil(jumpThenReady, 'readiness after a clock jump', 5_000);
    } finally {
      setSystemTime();
    }

    expect(checks).toBe(3);
  });

  it('fails an unsatisfied async condition with the expectation and timeout', async () => {
    await expect(
      waitUntil(() => Promise.resolve(false), 'the completed receipt', 10)
    ).rejects.toThrow('expected the completed receipt | received: nothing within 10ms');
  });

  it('fails an unsatisfied condition with the expectation and timeout', async () => {
    const condition = new FakeCondition(Infinity);

    // Several 5 ms polls wide. A 10 ms budget gave one check whenever the
    // first one or a Windows clock tick (about 15.6 ms) used it all up.
    await expect(waitUntil(condition.matches, 'the child PID marker', 100)).rejects.toThrow(
      'expected the child PID marker | received: nothing within 100ms'
    );
    expect(condition.checks, `received: ${condition.checks} checks`).toBeGreaterThan(1);
  });

  it('includes the last observation when readiness times out', async () => {
    const condition = new FakeCondition(Infinity);

    await expect(
      waitUntil(condition.matches, 'the child PID marker', 0, condition.describe)
    ).rejects.toThrow(
      'expected the child PID marker | received: nothing within 0ms; observed 1 readiness checks'
    );
  });

  it('ignores empty and partial PID files until publication is complete', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'wait-until-pid-'));
    const pidFile = join(directory, 'pid.txt');
    const publisher = new FakePidPublisher(pidFile);
    const clock = spyOn(performance, 'now').mockReturnValue(0);
    try {
      await waitUntil(publisher.hasCompleteMarker, 'the complete positive PID marker', 200);
      expect(publisher.observations).toEqual(['', '123', '12345\n']);
      expect(readFileSync(pidFile, 'utf8')).toBe('12345\n');
    } finally {
      clock.mockRestore();
      removeFixtureDirSync({ role: 'wait-until', path: directory });
    }
  });
});
