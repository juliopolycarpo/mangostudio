import { describe, expect, it } from 'bun:test';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';

import Anthropic from '@anthropic-ai/sdk';
import { ERROR_CODES } from '@mangostudio/shared/errors';
import OpenAI from 'openai';

import { DISK_FULL_MESSAGE } from '../../../../src/lib/disk-full';
import {
  EnvironmentUnavailableError,
  environmentUnavailableText,
} from '../../../../src/lib/environment-unavailable';
import { GENERATION_DEADLINE_MESSAGE } from '../../../../src/lib/generation-deadline-response';
import {
  describeTurnFailure,
  getAbortInterruptionReason,
  ProviderReplyError,
} from '../../../../src/modules/generation/application/turn-failure';
import { GenerationDeadlineError } from '../../../../src/services/providers/core/generation-deadline';
import { describeProviderFailure } from '../../../../src/services/providers/core/model-not-offered';

/** A local provider that reads the request and hangs up without answering. */
async function withHangingUpProvider(run: (baseURL: string) => Promise<void>): Promise<void> {
  const server = createServer((socket) => socket.once('data', () => socket.destroy()));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  } finally {
    server.close();
  }
}

const SDK_REQUESTS = [
  [
    'OpenAI',
    (baseURL: string) => new OpenAI({ apiKey: 'test', baseURL, maxRetries: 0 }).models.list(),
  ],
  [
    'Anthropic',
    (baseURL: string) => new Anthropic({ apiKey: 'test', baseURL, maxRetries: 0 }).models.list(),
  ],
] as const;

describe('describeTurnFailure', () => {
  it('uses the error message and its code for an ordinary failure', () => {
    const error = Object.assign(new Error('vendor exploded'), { code: 'vendor_code' });

    expect(describeTurnFailure(error)).toEqual({
      rawMessage: 'vendor exploded',
      message: 'vendor exploded',
      code: 'vendor_code',
    });
  });

  it('says that the connection was lost instead of quoting the advice of Bun', () => {
    // What Bun 1.4 and 1.5 throw when a socket drops under a streaming reply.
    const raw =
      'ECONNRESET: The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch()';
    const error = Object.assign(new TypeError(raw), { code: 'ECONNRESET' });

    const message = 'The connection to the model provider was lost. Try again.';
    expect(describeTurnFailure(error)).toEqual({ rawMessage: raw, message, code: 'ECONNRESET' });
    // As a turn_error event leaves it, for every provider but the Responses ones.
    expect(describeTurnFailure(new Error(raw))).toEqual({ rawMessage: raw, message });
  });

  it.each(SDK_REQUESTS)(
    'says that the connection was lost when it drops before the %s reply starts',
    async (_sdk, request) => {
      await withHangingUpProvider(async (baseURL) => {
        const error: unknown = await request(baseURL).then(
          () => undefined,
          (failure: unknown) => failure
        );
        const message = 'The connection to the model provider was lost. Try again.';

        expect(describeTurnFailure(error).message).toBe(message);
        // As a turn_error event leaves it: the text alone.
        const event = describeProviderFailure('a-model', error, 'Request failed');
        expect(describeTurnFailure(new Error(event)).message).toBe(message);
      });
    }
  );

  it('keeps the SDK text when the provider could not be reached at all', () => {
    const cause = Object.assign(
      new Error('Unable to connect. Is the computer able to access the url?'),
      {
        code: 'ConnectionRefused',
      }
    );
    const error = new OpenAI.APIConnectionError({ cause });

    expect(describeTurnFailure(error).message).toBe('Connection error.');
  });

  it('says that the disk of the hub is full instead of quoting SQLite', () => {
    const error = Object.assign(new Error('database or disk is full'), { code: 'SQLITE_FULL' });

    expect(describeTurnFailure(error)).toEqual({
      rawMessage: 'database or disk is full',
      message: DISK_FULL_MESSAGE,
      code: 'SQLITE_FULL',
    });
  });

  it('falls back to the generic text for a non-Error value', () => {
    expect(describeTurnFailure('boom')).toEqual({
      rawMessage: 'Stream generation failed',
      message: 'Stream generation failed',
    });
  });

  it('replaces an unreachable environment diagnostic with its fixed text', () => {
    const error = new EnvironmentUnavailableError('backing-off', 'raw diagnostic with /home/me');

    const description = describeTurnFailure(error);

    expect(description.message).toBe(environmentUnavailableText(error));
    expect(description.rawMessage).toBe('raw diagnostic with /home/me');
    expect(description.code).toBe(ERROR_CODES.ENVIRONMENT_UNAVAILABLE);
  });

  it('keeps a key in the log text only', () => {
    const error = new Error('Key sk-live-1234 refused by http://10.0.0.5:4000/v1');

    expect(describeTurnFailure(error)).toEqual({
      rawMessage: error.message,
      message: 'Key [key] refused by http://10.0.0.5:4000/v1',
    });
  });

  it('is described the same once wrapped as a provider reply error', () => {
    const cause = Object.assign(new Error('refused by 10.0.0.5'), { code: 'vendor_code' });
    const { message, code } = describeTurnFailure(new ProviderReplyError(cause));

    expect({ message, code }).toEqual({ message: 'refused by 10.0.0.5', code: 'vendor_code' });
  });

  it('hides the provider detail a deadline error carries', () => {
    const description = describeTurnFailure(
      new GenerationDeadlineError('secret-vendor-host text generation', 120_000)
    );

    expect(description.message).toBe(GENERATION_DEADLINE_MESSAGE);
    expect(description.rawMessage).toContain('secret-vendor-host');
  });
});

describe('getAbortInterruptionReason', () => {
  it.each(['client_disconnect', 'user_cancelled'] as const)('keeps the %s reason', (reason) => {
    const controller = new AbortController();
    controller.abort(reason);

    expect(getAbortInterruptionReason(controller.signal)).toBe(reason);
  });

  it('reports unknown for an abort with another reason', () => {
    const controller = new AbortController();
    controller.abort();

    expect(getAbortInterruptionReason(controller.signal)).toBe('unknown');
  });
});
