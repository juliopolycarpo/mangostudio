/** Requests a route's own schemas accept, for the tests that walk the whole route table. */
import type { TSchema } from 'typebox';
import Value from 'typebox/value';

import { BASELINE_BODIES, BASELINE_PARAMS, BASELINE_QUERIES } from './fixtures/strict-body-routes';

export interface RegisteredRoute {
  /** `METHOD /full/path/:pattern`, as Elysia lists a route. */
  readonly key: string;
  readonly method: string;
  readonly path: string;
  readonly body: TSchema | undefined;
  readonly params: TSchema | undefined;
  readonly query: TSchema | undefined;
}

interface ElysiaRoute {
  method: string;
  path: string;
  hooks?: { body?: unknown; params?: unknown; query?: unknown };
}

const asSchema = (value: unknown): TSchema | undefined =>
  typeof value === 'object' && value !== null ? (value as TSchema) : undefined;

/** Every route registered on `app`, WebSocket routes (method `WS`) included. */
export function registeredRoutes(app: object): RegisteredRoute[] {
  const { routes } = app as { routes: ElysiaRoute[] };
  return routes.map(({ method, path, hooks }) => ({
    key: `${method} ${path}`,
    method,
    path,
    body: asSchema(hooks?.body),
    params: asSchema(hooks?.params),
    query: asSchema(hooks?.query),
  }));
}

/** The schema's own minimal value, or `undefined` when TypeBox cannot create one. */
function createValue(schema: TSchema | undefined): unknown {
  if (!schema) return undefined;
  try {
    return Value.Create(schema);
  } catch {
    // A pattern- or format-constrained string.
    return undefined;
  }
}

/** A concrete URL path for a route pattern, using the params schema's own valid values where it has one. */
export function concretePath(route: Pick<RegisteredRoute, 'path' | 'params'>): string {
  const sample = (createValue(route.params) ?? {}) as Record<string, unknown>;
  return route.path.replace(/:([A-Za-z0-9_]+)|\*/g, (_match, name?: string) => {
    // `Value.Create` yields '' for an unconstrained string, which would drop the segment.
    const created = name && (BASELINE_PARAMS[name] ?? sample[name]);
    return encodeURIComponent(typeof created === 'string' && created ? created : 'sample');
  });
}

const baselines = new Map<string, unknown>();

/**
 * A body valid for the route's schema: a fixture when one exists, else the
 * schema's own minimal value. TypeBox cannot create a pattern- or format-
 * constrained string, so such a route needs a fixture; `undefined` marks that.
 */
export function baselineBodyFor(route: Pick<RegisteredRoute, 'key' | 'body'>): unknown {
  if (!baselines.has(route.key)) {
    baselines.set(route.key, BASELINE_BODIES[route.key] ?? createValue(route.body));
  }
  return baselines.get(route.key);
}

/** A query string valid for the route's schema, with its `?`; empty when it needs none. */
export function baselineQueryFor(route: Pick<RegisteredRoute, 'key' | 'query'>): string {
  const query = BASELINE_QUERIES[route.key] ?? createValue(route.query) ?? {};
  const fields = Object.entries(query as Record<string, unknown>);
  if (fields.length === 0) return '';
  // An empty string stands for "missing" in some routes, so an unconstrained one gets a value.
  const values = fields.map(([name, value]) => [name, String(value) || 'sample'] as const);
  return `?${new URLSearchParams(Object.fromEntries(values)).toString()}`;
}
