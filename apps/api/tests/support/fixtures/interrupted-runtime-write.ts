/**
 * The two ways a file write can end without the hub learning its outcome,
 * played against the real Local runtime: the runtime does the write, and the
 * hub then either never hears the answer or has stopped existing.
 */

import { spyOn } from 'bun:test';

import { RemoteError, RESERVED_ERROR_CODES } from '@mangostudio/protocol';
import { LOCAL_ENVIRONMENT_ID } from '@mangostudio/shared/environments';

import { getRuntimeClient } from '../../../src/services/runtime-client';
import { RuntimeRequestNoReplyError } from '../../../src/services/runtime-client/request-not-sent';

export interface InterruptedRuntimeWrite {
  /** Resolves once the runtime has changed the files. */
  readonly written: Promise<void>;
  /** Ends a held call, so the test leaves no lock or pending promise behind. */
  readonly release: () => void;
  readonly restore: () => void;
}

/**
 * `connection-lost` fails the call right after the write. `hub-died` holds the
 * answer, so nothing after the request runs until `release`, as after a kill.
 *
 * @example
 * const fault = await interruptRuntimeWrite(user.id, 'applyPatch', 'hub-died');
 */
export async function interruptRuntimeWrite(
  userId: string,
  method: 'applyPatch' | 'writeFile',
  outcome: 'connection-lost' | 'hub-died'
): Promise<InterruptedRuntimeWrite> {
  const runtime = await getRuntimeClient(userId, LOCAL_ENVIRONMENT_ID);
  const original = runtime.fs[method] as (...args: unknown[]) => Promise<unknown>;
  const wrote = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  const lost = () =>
    new RuntimeRequestNoReplyError(
      new RemoteError(RESERVED_ERROR_CODES.UNAVAILABLE, 'connection closed'),
      'connection-closed'
    );

  const spy = spyOn(runtime.fs, method).mockImplementation((async (...args: unknown[]) => {
    await original(...args);
    wrote.resolve();
    if (outcome === 'hub-died') await held.promise;
    throw lost();
  }) as never);

  return {
    written: wrote.promise,
    release: () => held.resolve(),
    restore: () => spy.mockRestore(),
  };
}
