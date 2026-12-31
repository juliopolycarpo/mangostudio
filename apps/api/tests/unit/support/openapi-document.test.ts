import { describe, expect, it } from 'bun:test';

import { createOpenApiDocumentLoader } from '../../support/harness/openapi-document';

describe('createOpenApiDocumentLoader', () => {
  it('requests the OpenAPI document once', async () => {
    let requests = 0;
    const load = createOpenApiDocumentLoader<{ request: number }>({
      handle: () => Promise.resolve(Response.json({ request: ++requests })),
    });

    expect(await load()).toEqual({ request: 1 });
    expect(await load()).toEqual({ request: 1 });
  });
});
