const PURGE_PATH_PREFIX = '/api/library/propagate/backups/';

/**
 * The purge endpoint with one answer per backup set, given when the test decides.
 *
 * Every other request goes to the `fetch` that was installed before this one,
 * so call `install()` after the scenario's own.
 */
export function createFakePurgeEndpoint() {
  const waiting = new Map<string, (response: Response) => void>();

  return {
    install() {
      const next = globalThis.fetch;
      globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
        const request =
          input instanceof Request ? input : new Request(new URL(input, 'http://localhost'), init);
        const { pathname } = new URL(request.url);
        if (request.method !== 'DELETE' || !pathname.startsWith(PURGE_PATH_PREFIX)) {
          return next(input, init);
        }
        const backupId = decodeURIComponent(pathname.slice(PURGE_PATH_PREFIX.length));
        return new Promise<Response>((resolve) => waiting.set(backupId, resolve));
      }) as typeof fetch;
      return this;
    },
    openPurges: () => [...waiting.keys()].sort(),
    fail(backupId: string) {
      const resolve = waiting.get(backupId);
      if (!resolve) {
        throw new Error(
          `(purge endpoint): expected an open purge for backup "${backupId}" | received: ${
            [...waiting.keys()].join(', ') || 'none'
          }`
        );
      }
      waiting.delete(backupId);
      resolve(
        Response.json({ error: 'injected purge failure', code: 'INTERNAL' }, { status: 500 })
      );
    },
  };
}
