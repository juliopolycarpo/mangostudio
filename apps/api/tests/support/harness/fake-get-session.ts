/**
 * A stand-in for Better Auth's `auth.api.getSession` that always answers with `session`: alone, or
 * together with response headers when the caller passes `returnHeaders`, as the real one does.
 *
 * @example
 * Object.assign(getAuth().api, { getSession: fakeGetSession({ user, session }) });
 */
export function fakeGetSession(session: unknown) {
  return (request?: { returnHeaders?: boolean }): Promise<unknown> =>
    Promise.resolve(
      request?.returnHeaders ? { headers: new Headers(), response: session } : session
    );
}
