import type { PropagationUndo } from '@mangostudio/shared/library';

const UNDO_PATH = '/api/library/propagate/undo';

/**
 * The undo endpoint with one answer per machine, given when the test decides.
 *
 * Undoing two backup sets sends two requests to the same path, told apart only
 * by their body, and the interesting states are the ones where both are open.
 * Every other request goes to the `fetch` that was installed before this one,
 * so call `install()` after the scenario's own.
 */
export function createFakeUndoEndpoint() {
  const waiting = new Map<string, (response: Response) => void>();

  function respond(environmentId: string, status: number, body: unknown): void {
    const resolve = waiting.get(environmentId);
    if (!resolve) {
      throw new Error(
        `(undo endpoint): expected an open undo for machine "${environmentId}" | received: ${
          [...waiting.keys()].join(', ') || 'none'
        }`
      );
    }
    waiting.delete(environmentId);
    resolve(Response.json(body, { status }));
  }

  return {
    install() {
      const next = globalThis.fetch;
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const request =
          input instanceof Request ? input : new Request(new URL(input, 'http://localhost'), init);
        if (new URL(request.url).pathname !== UNDO_PATH) return next(input, init);
        const { environmentId } = (await request.clone().json()) as { environmentId: string };
        return new Promise<Response>((resolve) => waiting.set(environmentId, resolve));
      }) as typeof fetch;
      return this;
    },
    openMachines: () => [...waiting.keys()].sort(),
    succeed(environmentId: string, backupId: string) {
      respond(environmentId, 200, {
        environmentId,
        backupId,
        restored: [{ locationId: 'claude-skills', destinationPath: `/${environmentId}/skills/gh` }],
        removed: [],
        skipped: [],
      } satisfies PropagationUndo);
    },
    fail(environmentId: string) {
      respond(environmentId, 500, { error: 'injected undo failure', code: 'INTERNAL' });
    },
  };
}
