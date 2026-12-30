import { describe, expect, it } from 'bun:test';

import { ApiError, unwrapApi } from '../../../src/lib/utils';

/** The union Eden returns, down to what `unwrapApi` reads. */
type FakeEdenResult =
  | { data: { name: string }; error: null }
  | { data: null; error: { status: 409; value: { error: string; code: string } } };

function answer(result: FakeEdenResult): Promise<FakeEdenResult> {
  return Promise.resolve(result);
}

describe('unwrapApi', () => {
  it('returns the success body with the type of the route', async () => {
    const body = await unwrapApi(answer({ data: { name: 'main' }, error: null }));

    // Fails to compile if the failure branch's `null` leaks into the type.
    const name: string = body.name;
    expect(name).toBe('main');
  });

  it('throws an ApiError that carries the failed body', async () => {
    const failure = await unwrapApi(
      answer({
        data: null,
        error: { status: 409, value: { error: 'Already exists', code: 'CONFLICT' } },
      })
    ).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(ApiError);
    expect(failure).toMatchObject({ serverMessage: 'Already exists', code: 'CONFLICT' });
  });
});
