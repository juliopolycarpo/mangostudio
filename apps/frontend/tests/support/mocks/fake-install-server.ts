import type { InstallRecipePreview, InstallStreamEvent } from '@mangostudio/shared/environments';

/** The requests of one install step that a test can hold back. */
type HoldableRequest = 'prepare' | 'start';

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

/**
 * The hub's install endpoints, driven by the test one step at a time.
 *
 * A run stays open until `finish` sends its exit event, so a test can change what
 * is on screen while a step runs. The environments list is empty until `answer`
 * replaces it, and a request nothing answers gets `{}`.
 *
 * @example
 * const server = new FakeInstallServer([NVM_RECIPE, NODE_RECIPE]);
 * globalThis.fetch = server.fetch;
 */
export class FakeInstallServer {
  /** Recipe ids in the order each request for them arrived. */
  readonly prepared: string[] = [];
  readonly started: string[] = [];
  readonly cancelledRunIds: string[] = [];

  readonly #recipes: readonly InstallRecipePreview[];
  readonly #logs = new Map<string, ReadableStreamDefaultController<Uint8Array>>();
  readonly #holds = new Map<string, Promise<void>>();
  readonly #answers = new Map<string, unknown>([['/api/environments', []]]);

  constructor(recipes: readonly InstallRecipePreview[]) {
    this.#recipes = recipes;
  }

  static runIdFor(recipeId: string): string {
    return `run-${recipeId}`;
  }

  /** Records `request` for `recipeId` on arrival, but answers only once released. */
  hold(request: HoldableRequest, recipeId: string): () => void {
    const { promise, resolve } = Promise.withResolvers<void>();
    this.#holds.set(`${request} ${recipeId}`, promise);
    return resolve;
  }

  /** What a read of `pathname` returns from now on. */
  answer(pathname: string, body: unknown): void {
    this.#answers.set(pathname, body);
  }

  hasOpenLog(recipeId: string): boolean {
    return this.#logs.has(FakeInstallServer.runIdFor(recipeId));
  }

  /** Writes one output line and the exit event, then closes the log. */
  finish(recipeId: string, status: 'succeeded' | 'failed' = 'succeeded'): void {
    const log = this.#logs.get(FakeInstallServer.runIdFor(recipeId));
    if (!log) throw new Error(`(fake install server): no open log for recipe: ${recipeId}`);
    const events: InstallStreamEvent[] = [
      { type: 'log', stream: 'stdout', line: `output of ${recipeId}`, done: false },
      {
        type: 'exit',
        code: status === 'succeeded' ? 0 : 1,
        status,
        truncated: false,
        durationMs: 1200,
        done: true,
      },
    ];
    const encoder = new TextEncoder();
    for (const event of events) log.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
    log.close();
  }

  readonly fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = input instanceof Request ? input.url : String(input);
    const { pathname } = new URL(url, 'http://localhost');

    const run = /\/environments\/install\/([^/]+)\/(log|cancel)$/.exec(pathname);
    if (run) {
      const runId = decodeURIComponent(run[1] ?? '');
      if (run[2] === 'log') return this.#openLog(runId);
      this.cancelledRunIds.push(runId);
      return json({ runId, cancellationRequested: true });
    }

    if (pathname.endsWith('/environments/install/prepare')) {
      const recipe = this.#requestedRecipe(init);
      this.prepared.push(recipe.id);
      await this.#holds.get(`prepare ${recipe.id}`);
      return json({ preparationId: `preparation-${recipe.id}`, expiresAt: null, recipe });
    }

    if (pathname.endsWith('/environments/install')) {
      const recipe = this.#requestedRecipe(init);
      this.started.push(recipe.id);
      await this.#holds.get(`start ${recipe.id}`);
      return json({ runId: FakeInstallServer.runIdFor(recipe.id), attached: false });
    }

    return json(this.#answers.get(pathname) ?? {});
  }) as typeof fetch;

  #openLog(runId: string): Response {
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => {
        this.#logs.set(runId, controller);
      },
    });
    return new Response(body, {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    });
  }

  #requestedRecipe(init: RequestInit | undefined): InstallRecipePreview {
    const body = init?.body;
    if (typeof body !== 'string') {
      throw new Error(`(fake install server): expected a JSON body | received: ${typeof body}`);
    }
    const { recipeId } = JSON.parse(body) as { recipeId: string };
    const recipe = this.#recipes.find((candidate) => candidate.id === recipeId);
    if (!recipe) throw new Error(`(fake install server): unknown recipe: ${recipeId}`);
    return recipe;
  }
}
