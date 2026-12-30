import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';

import { ApiErrorResponseSchema, ERROR_CODES } from '@mangostudio/shared/errors';
import { Elysia } from 'elysia';
import Value from 'typebox/value';

import { loadConfigForTest } from '../../../src/lib/config';
import { requireAuth } from '../../../src/plugins/auth-middleware';
import { errorHandler } from '../../../src/plugins/error-handler';
import { authRoutes } from '../../../src/routes/auth';
import { insertTestUser } from '../../support/factories';
import { createApiTestApp } from '../../support/harness/create-api-test-app';
import { BASE_TEST_AUTH } from '../../support/setup/test-environment';

const app = createApiTestApp(authRoutes);

describe('Auth routes', () => {
  let previousLogSetting: string | undefined;

  beforeEach(() => {
    previousLogSetting = process.env.MANGOSTUDIO_DIAGNOSTIC_LOGS;
  });

  afterEach(() => {
    mock.restore();
    if (previousLogSetting === undefined) {
      delete process.env.MANGOSTUDIO_DIAGNOSTIC_LOGS;
      return;
    }
    process.env.MANGOSTUDIO_DIAGNOSTIC_LOGS = previousLogSetting;
  });

  test('GET /auth/ok — deve retornar ok', async () => {
    const res = await app.handle(new Request('http://localhost/auth/ok'));
    expect(res.status).toBe(200);
  });

  test('GET /auth/sign-up-status says whether a sign-up would be admitted', async () => {
    await insertTestUser();
    const readStatus = async (allowSignUp: boolean): Promise<unknown> => {
      loadConfigForTest({
        auth: { ...BASE_TEST_AUTH },
        security: { trustProxy: false, allowDirectLoopback: true, allowSignUp },
      });
      return (await app.handle(new Request('http://localhost/auth/sign-up-status'))).json();
    };

    expect(await readStatus(false)).toEqual({ open: false });
    expect(await readStatus(true)).toEqual({ open: true });
  });

  test('POST /auth/sign-up/email — deve falhar com dados inválidos', async () => {
    // Use a password exceeding maxPasswordLength (128) to guarantee rejection
    const res = await app.handle(
      new Request('http://localhost/auth/sign-up/email', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'test@example.com',
          password: 'x'.repeat(200),
          name: 'Test',
        }),
      })
    );
    expect(res.status).toBeGreaterThanOrEqual(400);
  });

  test('DELETE /auth/session returns canonical method-not-allowed error', async () => {
    const res = await app.handle(
      new Request('http://localhost/auth/session', { method: 'DELETE' })
    );

    expect(res.status).toBe(405);
    expect(res.headers.get('allow')).toBe('GET, POST');

    const payload = await res.json();
    expect(Value.Check(ApiErrorResponseSchema, payload)).toBe(true);
    expect(payload).toEqual({
      error: 'Method not allowed',
      code: ERROR_CODES.METHOD_NOT_ALLOWED,
    });
  });

  test('hands Better Auth a readable body when composed with the error handler', async () => {
    // The passthrough route gives Better Auth the raw `Request` to read. Any
    // globally scoped error handler makes Elysia materialise the body first,
    // which consumes the stream and turns every sign-up and sign-in into
    // `Invalid JSON in request body` — a 400 that the assertions above cannot
    // tell apart from a legitimate rejection.
    //
    // `errorHandler` is therefore mounted here rather than relying on the
    // shared harness, which does not include it: this pins the composition
    // production actually runs, and a successful sign-up is the only outcome
    // that proves the body survived.
    // Mounted under `/api` because Better Auth matches against its configured
    // `basePath` of `/api/auth`; the other tests here reach the passthrough
    // route without it and get a 404 back from Better Auth, which their
    // `>= 400` assertions cannot distinguish from a real rejection either.
    const composed = createApiTestApp(
      new Elysia({ prefix: '/api' }).use(errorHandler).use(authRoutes)
    );

    const res = await composed.handle(
      new Request('http://localhost/api/auth/sign-up/email', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: `body-intact-${crypto.randomUUID()}@mangostudio.test`,
          password: 'correct-horse-battery-staple',
          name: 'Body Intact',
        }),
      })
    );

    expect(res.status).toBe(200);
  });

  test('protected routes return canonical unauthorized error', async () => {
    const privateRoutes = new Elysia().use(requireAuth).get('/private', () => ({ ok: true }));
    const privateApp = createApiTestApp(privateRoutes);

    const res = await privateApp.handle(new Request('http://localhost/private'));

    expect(res.status).toBe(401);

    const payload = await res.json();
    expect(Value.Check(ApiErrorResponseSchema, payload)).toBe(true);
    expect(payload).toEqual({ error: 'Unauthorized', code: ERROR_CODES.UNAUTHORIZED });
  });

  test('auth diagnostics stay silent when disabled', async () => {
    process.env.MANGOSTUDIO_DIAGNOSTIC_LOGS = '0';
    const lines: string[] = [];
    spyOn(console, 'warn').mockImplementation((line: string) => lines.push(line));

    await app.handle(new Request('http://localhost/auth/session', { method: 'DELETE' }));

    expect(lines).toHaveLength(0);
  });

  test('auth diagnostics emit structured JSON when enabled', async () => {
    process.env.MANGOSTUDIO_DIAGNOSTIC_LOGS = '1';
    const lines: string[] = [];
    spyOn(console, 'warn').mockImplementation((line: string) => lines.push(line));

    await app.handle(new Request('http://localhost/auth/session', { method: 'DELETE' }));

    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0])).toMatchObject({
      level: 'info',
      scope: 'auth-plugin',
      event: 'request',
      metadata: { method: 'DELETE', path: '/auth/session' },
    });
  });
});
