/**
 * Builds the request a browser sends to a JSON route, for `app.handle`. The body is serialized and
 * the content type set only when there is a body; `headers` adds to that.
 *
 * @example
 * await app.handle(jsonRequest('/mcp/servers', 'POST', { name: 'weather' }));
 */
export function jsonRequest(
  path: string,
  method: string,
  body?: unknown,
  headers: Readonly<Record<string, string>> = {}
): Request {
  return new Request(`http://localhost${path}`, {
    method,
    headers: body === undefined ? headers : { 'content-type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}
