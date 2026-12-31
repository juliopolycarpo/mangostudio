import { expect } from 'bun:test';

/** Returns a reader of `/scalar/json` that requests the document once and then reuses it. */
export function createOpenApiDocumentLoader<Document>(app: {
  handle(request: Request): Promise<Response>;
}): () => Promise<Document> {
  let cachedDocument: Document | null = null;
  return async () => {
    if (cachedDocument) return cachedDocument;
    const response = await app.handle(new Request('http://localhost/scalar/json'));
    expect(response.status).toBe(200);
    cachedDocument = (await response.json()) as Document;
    return cachedDocument;
  };
}
