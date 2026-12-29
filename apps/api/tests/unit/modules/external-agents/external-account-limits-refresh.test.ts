import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test';

import type { ExternalAccountLimits } from '@mangostudio/shared/external-agents';

import { moduleMockerFor } from '../../../support/mocks/module-mocks';

const mockModule = moduleMockerFor(import.meta.dir);

const refreshAccountUsage = mock(() => Promise.resolve({ limits: undefined }));
const getRuntimeClient = mock(() =>
  Promise.resolve({
    externalAgents: { refreshAccountUsage },
  })
);
const writeExternalAccountLimitsCache = mock(() =>
  Promise.reject(new Error('account limits cache write failed'))
);

/** The registry restores faked modules after every test, so each test installs them again. */
async function installFakes(): Promise<void> {
  await mockModule('../../../../src/services/runtime-client', () => ({
    getRuntimeClient,
  }));

  await mockModule(
    '../../../../src/modules/external-agents/infrastructure/external-account-limits-cache',
    () => ({
      writeExternalAccountLimitsCache,
      // eslint-disable-next-line @typescript-eslint/require-await -- The test double preserves its Promise-returning interface contract.
      readExternalAccountLimitsCache: async () => undefined,
    })
  );
}

// Installed before the dynamic import below so the module under test binds the fakes.
await installFakes();

beforeEach(installFakes);

const { cacheExternalAccountLimitsBestEffort, refreshExternalAccountLimits } =
  await import('../../../../src/modules/external-agents/application/external-account-limits');

const { externalSessionManager } =
  await import('../../../../src/modules/external-agents/application/external-session-manager');

const LIMITS: ExternalAccountLimits = {
  targetId: 'codex',
  windows: [{ usedPercent: 42 }],
  observedAtMs: 1_000,
};

afterEach(() => {
  getRuntimeClient.mockClear();
  refreshAccountUsage.mockClear();
  writeExternalAccountLimitsCache.mockClear();
});

describe('refreshExternalAccountLimits', () => {
  it.each([
    ['asks the open session of the account', 'session-1', { sessionId: 'session-1' }],
    ['asks without a session when none is open', undefined, {}],
  ])('%s', async (_what, open, expected) => {
    const key = {
      userId: 'user-1',
      environmentId: 'local',
      targetId: 'codex',
      vendorAccountFingerprint: 'account-a',
    } as const;
    const sessionOfAccount = spyOn(externalSessionManager, 'sessionOfAccount').mockReturnValue(
      open
    );
    try {
      await refreshExternalAccountLimits(key);

      expect(sessionOfAccount).toHaveBeenCalledWith(key);
      expect(refreshAccountUsage.mock.calls.map(([params]: unknown[]) => params)).toEqual([
        { targetId: 'codex', timeoutMs: 30_000, ...expected },
      ]);
    } finally {
      sessionOfAccount.mockRestore();
    }
  });

  it("stamps a refreshed snapshot with the hub's clock", async () => {
    refreshAccountUsage.mockImplementationOnce(() => Promise.resolve({ limits: LIMITS }) as never);
    writeExternalAccountLimitsCache.mockImplementationOnce(() => Promise.resolve() as never);
    const startedAt = Date.now();

    const result = await refreshExternalAccountLimits({
      userId: 'user-1',
      environmentId: 'local',
      targetId: 'codex',
      vendorAccountFingerprint: null,
    });

    expect(result?.observedAtMs).toBeGreaterThanOrEqual(startedAt);
    expect(result?.windows).toEqual(LIMITS.windows);
  });

  it('returns unknown when runtime-client acquisition fails', async () => {
    getRuntimeClient.mockImplementationOnce(() => Promise.reject(new Error('runtime down')));

    const result = await refreshExternalAccountLimits({
      userId: 'user-1',
      environmentId: 'local',
      targetId: 'codex',
      vendorAccountFingerprint: null,
    });

    expect(result).toBeUndefined();
    expect(refreshAccountUsage).not.toHaveBeenCalled();
  });

  it('returns unknown when the runtime refresh itself fails', async () => {
    refreshAccountUsage.mockImplementationOnce(() => Promise.reject(new Error('probe failed')));

    const result = await refreshExternalAccountLimits({
      userId: 'user-1',
      environmentId: 'local',
      targetId: 'codex',
      vendorAccountFingerprint: null,
    });

    expect(result).toBeUndefined();
  });
});

describe('cacheExternalAccountLimitsBestEffort', () => {
  it('swallows a cache write rejection without an unhandled rejection', async () => {
    let unhandled: unknown;
    const onUnhandled = (reason: unknown) => {
      unhandled = reason;
    };
    process.on('unhandledRejection', onUnhandled);

    expect(() =>
      cacheExternalAccountLimitsBestEffort(
        {
          userId: 'user-1',
          environmentId: 'local',
          targetId: 'codex',
          vendorAccountFingerprint: null,
        },
        LIMITS,
        { sessionId: 'session-1' }
      )
    ).not.toThrow();

    await Promise.resolve();
    await Promise.resolve();
    process.off('unhandledRejection', onUnhandled);

    expect(writeExternalAccountLimitsCache).toHaveBeenCalled();
    expect(unhandled).toBeUndefined();
  });
});
