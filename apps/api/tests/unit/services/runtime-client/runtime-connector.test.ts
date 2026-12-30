import { describe, expect, it } from 'bun:test';

import { RemoteError, RESERVED_ERROR_CODES } from '@mangostudio/protocol';

import { launchFailureWithReason } from '../../../../src/services/runtime-client/runtime-connector';

describe('launchFailureWithReason', () => {
  it('keeps the typed code and details of the launch and adds the reason', () => {
    const launch = new RemoteError('PROTOCOL_MISMATCH', 'too old', { peer: '0.9' });

    const failure = launchFailureWithReason(launch, { sshFailureReason: 'runtime-missing' });

    expect({ code: failure.code, message: failure.message, details: failure.details }).toEqual({
      code: 'PROTOCOL_MISMATCH',
      message: 'too old',
      details: { peer: '0.9', sshFailureReason: 'runtime-missing' },
    });
  });

  it('returns a typed error unchanged when the reason is unknown', () => {
    const launch = new RemoteError('PROTOCOL_MISMATCH', 'too old');

    expect(launchFailureWithReason(launch, { containerFailureReason: 'unknown' })).toBe(launch);
  });

  it('types an untyped failure as unavailable, even when the reason is unknown', () => {
    const failure = launchFailureWithReason(new Error('exit 125'), {
      containerFailureReason: 'unknown',
    });

    expect({ code: failure.code, message: failure.message, details: failure.details }).toEqual({
      code: RESERVED_ERROR_CODES.UNAVAILABLE,
      message: 'exit 125',
      details: { containerFailureReason: 'unknown' },
    });
  });
});
