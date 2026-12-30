import { afterEach, beforeEach, jest } from 'bun:test';

export type FetchScenarioKey = `${string} ${string}`;

interface FetchScenarioResponse {
  body?: unknown;
  headers?: HeadersInit;
  status?: number;
}

type FetchImplementation = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

/**
 * The mock surface the scenario exposes, spelled out rather than inferred from
 * `jest.fn`'s return type.
 *
 * The declared interface is what every scenario's type inference hangs off, and
 * `settings-page-secret.integration.test.tsx` names it explicitly — keep it
 * narrower than `Mock` so a scenario can only be driven through the calls the
 * helper actually supports.
 */
export interface FetchScenarioMock {
  (input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
  readonly mock: { readonly calls: [RequestInfo | URL, (RequestInit | undefined)?][] };
  mockClear(): unknown;
  mockImplementation(implementation: FetchImplementation): unknown;
  mockResolvedValue(value: Response): unknown;
  getMockImplementation(): FetchImplementation | undefined;
}

function getRequestUrl(input: RequestInfo | URL): URL {
  if (input instanceof Request) {
    return new URL(input.url);
  }

  if (input instanceof URL) {
    return input;
  }

  return new URL(input, 'http://localhost');
}

function getRequestMethod(input: RequestInfo | URL, init?: RequestInit): string {
  if (init?.method) {
    return init.method.toUpperCase();
  }

  if (input instanceof Request) {
    return input.method.toUpperCase();
  }

  return 'GET';
}

/**
 * Creates a fetch scenario registry for frontend integration tests.
 *
 * **Escopo:** Use exclusivamente em testes de hooks React (ex: `use-messages-query`,
 * `use-gallery-query`) que disparam `fetch` via Eden Treaty no ambiente DOM
 * simulado — onde o app Elysia não está disponível.
 *
 * Para testes de contrato de API, prefira `createApiTestApp` + `app.handle()`
 * no workspace `@mangostudio/api`.
 *
 * Prefer {@link installFetchScenario}, which installs and restores it around each
 * test. Call this one directly when a test needs `fetch` untouched until a given
 * moment.
 *
 * @returns Helpers to register mocked responses and install a global fetch mock.
 */
export function createFetchScenario() {
  const originalFetch = globalThis.fetch;
  const responses = new Map<FetchScenarioKey, FetchScenarioResponse>();
  const networkFailures = new Set<FetchScenarioKey>();
  const respondFromRegistry: FetchImplementation = (input, init) => {
    const method = getRequestMethod(input, init);
    const url = getRequestUrl(input);
    const key = `${method} ${url.pathname}${url.search}` as FetchScenarioKey;
    if (networkFailures.has(key)) {
      // What a browser `fetch` rejects with when the connection itself fails.
      return Promise.reject(new TypeError('Failed to fetch'));
    }
    const response = responses.get(key);

    if (!response) {
      return Promise.reject(new Error(`[fetch-scenario] Unhandled request: ${key}`));
    }

    // A bodyless mock must not claim `application/json`: Eden Treaty parses by
    // Content-Type, so an empty body behind that header makes `JSON.parse('')`
    // throw and turns a real 204 into a client-side failure. Elysia sends no
    // Content-Type on 204, so neither does this mock.
    const hasBody = response.body !== undefined;

    return Promise.resolve(
      new Response(hasBody ? JSON.stringify(response.body) : null, {
        status: response.status ?? 200,
        headers: {
          ...(hasBody && { 'Content-Type': 'application/json' }),
          ...response.headers,
        },
      })
    );
  };
  // `jest.fn` is generic over the implementation it wraps, so it satisfies the
  // declared surface structurally but not nominally. `FetchScenarioMock` is
  // what the scenario's consumers are held to.
  const fetchMock = jest.fn(respondFromRegistry) as unknown as FetchScenarioMock;

  return {
    fetchMock,

    /**
     * Registers a JSON response for a method and path pair.
     *
     * @param method - HTTP method.
     * @param path - Request path, including optional search params.
     * @param response - Mock response details.
     */
    respondWithJson(method: string, path: string, response: FetchScenarioResponse = {}) {
      responses.set(`${method.toUpperCase()} ${path}`, response);
      return this;
    },

    /**
     * Makes a method and path pair fail the way a dropped connection does:
     * `fetch` rejects with a `TypeError` and no response ever arrives.
     *
     * @example
     * scenario.failWithNetworkError('POST', '/api/terminals');
     */
    failWithNetworkError(method: string, path: string) {
      networkFailures.add(`${method.toUpperCase()} ${path}`);
      return this;
    },

    /**
     * Installs the scenario fetch mock on globalThis.
     */
    install() {
      // Assigned directly — `bun test` has no runner-managed global stubbing,
      // so `restore()` puts back the captured original itself.
      globalThis.fetch = fetchMock as unknown as typeof fetch;
      return this;
    },

    /**
     * Restores the previous global fetch implementation and forgets everything
     * one test gave the scenario: its responses, its recorded calls, and an
     * implementation it swapped in through `fetchMock.mockImplementation`.
     */
    restore() {
      responses.clear();
      networkFailures.clear();
      // `mockClear`, not `mockReset`: under `bun test` a reset strips the
      // implementation `jest.fn(impl)` was given, so the second test in a file
      // would get a `fetch` that returns `undefined` and every request after
      // it fails. Clearing alone keeps a swapped implementation, which would
      // then answer for whichever test runs next, so the registry goes back in.
      fetchMock.mockClear();
      fetchMock.mockImplementation(respondFromRegistry);
      globalThis.fetch = originalFetch;
    },
  };
}

/**
 * A fetch scenario installed before each test of the scope that calls this and
 * restored after it. Restoring forgets the test's responses and recorded calls,
 * so register what a test needs in the test or in a `beforeEach`.
 *
 * Its hooks are registered by the call itself, so it runs ahead of any hook the
 * scope registers later.
 *
 * @example
 * const scenario = installFetchScenario();
 * it('lists chats', async () => {
 *   scenario.respondWithJson('GET', '/api/chats', { body: [] });
 * });
 */
export function installFetchScenario() {
  const scenario = createFetchScenario();
  beforeEach(() => {
    scenario.install();
  });
  afterEach(() => {
    scenario.restore();
  });
  return scenario;
}
