/**
 * Which failed file mutations prove that nothing changed. Anything else keeps
 * the write on record, so a wrong `true` here lets an undo claim too much.
 */

import { describe, expect, it } from 'bun:test';

import { RemoteError, RESERVED_ERROR_CODES, type ReservedErrorCode } from '@mangostudio/protocol';

import {
  RuntimeRequestNoReplyError,
  RuntimeRequestNotSentError,
} from '../../../../src/services/runtime-client/request-not-sent';
import {
  noteRuntimeFailure,
  provesNothingChanged,
} from '../../../../src/services/runtime-client/unchanged-files';

function proves(wireError: unknown): boolean {
  const translated = new Error('translated');
  noteRuntimeFailure(wireError, translated);
  return provesNothingChanged(translated);
}

function answered(code: ReservedErrorCode, details?: Record<string, unknown>): RemoteError {
  return new RemoteError(code, 'runtime answer', details);
}

describe('provesNothingChanged', () => {
  it.each([
    ['a request that was never sent', new RuntimeRequestNotSentError('fs.write-file', undefined)],
    ['a policy refusal', answered(RESERVED_ERROR_CODES.DENIED)],
    ['invalid parameters', answered(RESERVED_ERROR_CODES.INVALID_PARAMS)],
    ['a stale file', answered(RESERVED_ERROR_CODES.INTERNAL, { kind: 'stale_file' })],
    ['a path refusal', answered(RESERVED_ERROR_CODES.INTERNAL, { kind: 'path_access' })],
  ])('is true for %s', (_name, error) => {
    expect(proves(error)).toBe(true);
  });

  it.each([
    [
      'a lost connection',
      new RuntimeRequestNoReplyError(
        answered(RESERVED_ERROR_CODES.UNAVAILABLE),
        'connection-closed'
      ),
    ],
    [
      'a deadline',
      new RuntimeRequestNoReplyError(answered(RESERVED_ERROR_CODES.TIMEOUT), 'deadline'),
    ],
    ['a cancel', answered(RESERVED_ERROR_CODES.CANCELLED)],
    ['a fault inside the runtime', answered(RESERVED_ERROR_CODES.INTERNAL)],
    [
      'a write that may be half done',
      answered(RESERVED_ERROR_CODES.INTERNAL, { kind: 'path_access', pathsMayHaveChanged: true }),
    ],
    [
      'a patch that could not be rolled back',
      answered(RESERVED_ERROR_CODES.INTERNAL, { kind: 'path_access', changedPaths: ['/a'] }),
    ],
    ['an error from somewhere else', new Error('disk full')],
  ])('is false for %s', (_name, error) => {
    expect(proves(error)).toBe(false);
  });
});
