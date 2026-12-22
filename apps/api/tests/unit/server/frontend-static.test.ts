/**
 * Embedded frontend serving: when the registry is populated (standalone
 * binary), the server resolves URLs through the embedded manifest and never
 * touches the filesystem `public/` directory; when it is empty (dev/source
 * runs), the existing filesystem path is used.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

import { ApiErrorResponseSchema, ERROR_CODES } from '@mangostudio/shared/errors';
import { BUILD_STATE_FILE, BUILD_STATE_URL_PATH } from '@mangostudio/shared/utils/dist-files';
import { Elysia, NotFound } from 'elysia';
import Value from 'typebox/value';

import type { App } from '../../../src/app';
import { contentEtag } from '../../../src/lib/http-cache';
import { errorHandler } from '../../../src/plugins/error-handler';
import { createUploadedFileRoutes } from '../../../src/routes/uploaded-files';
import {
  registerEmbeddedFrontend,
  resetEmbeddedFrontend,
} from '../../../src/server/embedded-frontend';
import { clearFrontendFallback, frontendNotFound } from '../../../src/server/frontend-fallback';
import { registerFrontend } from '../../../src/server/frontend-static';
import { removeFixtureDirSync } from '../../support/remove-fixture-dir';

const INDEX_HTML = '<html><body>embedded index</body></html>';
const ASSET_JS = 'console.log("embedded")';
const UPLOAD_BYTES = 'not-really-a-png';
const SHELL_PATHS = ['/', '/settings', '/index.html', '/index%2ehtml'];
/** What `build.ts` emits as the deployer-editable runtime config. */
const RUNTIME_CONFIG_JS = 'window.__MANGO_CONFIG__ = { apiUrl: "" };\n';

let assetDir: string;
/** Extra fixture directories a test created; removed together in afterEach. */
const temporaryDirs: string[] = [];

function buildApp(frontendDir = '/nonexistent-frontend-dir'): (path: string) => Promise<Response> {
  const app = new Elysia()
    .onError(NotFound, ({ request }) => frontendNotFound(request))
    .use(new Elysia({ prefix: '/api' }).use(errorHandler));
  registerFrontend(app as unknown as App, frontendDir);
  return (path: string) => app.handle(new Request(`http://localhost${path}`));
}

async function expectJsonNotFound(response: Response): Promise<void> {
  expect(response.status).toBe(404);
  expect(response.headers.get('content-type')).toContain('application/json');
  const payload: unknown = await response.json();
  expect(Value.Check(ApiErrorResponseSchema, payload)).toBe(true);
  expect(payload).toEqual({ error: 'Not found', code: ERROR_CODES.NOT_FOUND });
}

/**
 * Named auth stand-in: preserve the mounted wildcard shape without invoking Better Auth.
 * Usage: app.all('/*', { parse: 'none' }, fakeMountedAuthHandler).
 */
function fakeMountedAuthHandler({ path }: { path: string }): string {
  return `wildcard:${path}`;
}

beforeEach(() => {
  assetDir = mkdtempSync(join(tmpdir(), 'embedded-frontend-'));
  writeFileSync(join(assetDir, 'index.html'), INDEX_HTML);
  writeFileSync(join(assetDir, 'index-AbCd1234.js'), ASSET_JS);
});

afterEach(() => {
  resetEmbeddedFrontend();
  clearFrontendFallback();
  removeFixtureDirSync({ role: 'frontend-static', path: assetDir });
  while (temporaryDirs.length > 0) {
    removeFixtureDirSync({ role: 'frontend-static', path: temporaryDirs.pop() as string });
  }
});

describe('registerFrontend with embedded assets', () => {
  function registerEmbedded(): (path: string) => Promise<Response> {
    registerEmbeddedFrontend({
      '/index.html': join(assetDir, 'index.html'),
      '/assets/index-AbCd1234.js': join(assetDir, 'index-AbCd1234.js'),
    });
    return buildApp();
  }

  test('serves index.html at / with no-cache', async () => {
    const get = registerEmbedded();
    const response = await get('/');

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-cache');
    expect(await response.text()).toBe(INDEX_HTML);
  });

  test('serves manifest assets with an immutable cache header', async () => {
    const get = registerEmbedded();
    const response = await get('/assets/index-AbCd1234.js');

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect(await response.text()).toBe(ASSET_JS);
  });

  test('derives the shell ETag from content, never from stat', async () => {
    // Inside a compiled binary the embedded index.html stats *successfully*
    // with `mtimeMs: 0`, and its byte size is stable across builds because
    // hashed asset names are fixed-length — so a size+mtime validator is the
    // same constant in every release and an upgraded binary answers 304 to the
    // previous build's shell. Mimic that stat shape on the fixture and pin the
    // validator to the bytes instead.
    utimesSync(join(assetDir, 'index.html'), 0, 0);
    const get = registerEmbedded();
    const response = await get('/');

    const etag = response.headers.get('etag');
    expect(etag).toBe(contentEtag(INDEX_HTML));
    expect(etag).not.toMatch(/-0"$/);
  });

  // A route added here is one the Elysia AOT build cannot capture: it runs after `app.ts` is built.
  test('registers no route of its own, embedded or from disk', () => {
    registerEmbedded();
    const embedded = new Elysia();
    registerFrontend(embedded as unknown as App, assetDir);
    resetEmbeddedFrontend();
    const fromDisk = new Elysia();
    registerFrontend(fromDisk as unknown as App, assetDir);

    expect({
      embedded: embedded.routes.map(({ path }) => path),
      fromDisk: fromDisk.routes.map(({ path }) => path),
    }).toEqual({ embedded: [], fromDisk: [] });
  });

  test('falls back to index.html for SPA routes', async () => {
    const get = registerEmbedded();
    const response = await get('/settings');

    expect(response.status).toBe(200);
    expect(await response.text()).toBe(INDEX_HTML);
  });

  test('does not swallow /api, unknown /api/*, or missing asset paths', async () => {
    const get = registerEmbedded();

    await expectJsonNotFound(await get('/api'));
    await expectJsonNotFound(await get('/api/nope'));
    await expectJsonNotFound(await get('/%61pi/nope'));
    expect((await get('/assets/missing.js')).status).toBe(404);
    expect((await get('/never-built%2esvg')).status).toBe(404);
  });

  // The manifest holds decoded paths, so an encoded spelling misses the first lookup. It used to
  // end there: `isSpaRoute` decodes, sees a root file and declines, so the shipped binary 404'd a
  // file it holds, while the same request off disk was served, because `resolveFrontendFile` decodes.
  describe('percent-encoded paths', () => {
    function registerWithRootFiles(): (path: string) => Promise<Response> {
      writeFileSync(join(assetDir, 'favicon.ico'), UPLOAD_BYTES);
      writeFileSync(join(assetDir, 'config.js'), RUNTIME_CONFIG_JS);
      registerEmbeddedFrontend({
        '/index.html': join(assetDir, 'index.html'),
        '/assets/index-AbCd1234.js': join(assetDir, 'index-AbCd1234.js'),
        '/favicon.ico': join(assetDir, 'favicon.ico'),
        '/config.js': join(assetDir, 'config.js'),
      });
      return buildApp();
    }

    test('serves a root file, with the headers its plain spelling gets', async () => {
      const get = registerWithRootFiles();

      const literal = await get('/favicon.ico');
      const encoded = await get('/favicon%2eico');

      expect(encoded.status).toBe(200);
      expect(await encoded.text()).toBe(UPLOAD_BYTES);
      expect(encoded.headers.get('cache-control')).toBe(literal.headers.get('cache-control'));
      // Content-derived, not stat-derived: in the shipped binary these files
      // stat as `mtimeMs: 0` (see the shell ETag test), so the bytes are the
      // only validator that changes when a release changes them.
      expect(literal.headers.get('etag')).toBe(contentEtag(UPLOAD_BYTES));
      expect(encoded.headers.get('etag')).toBe(literal.headers.get('etag'));
    });

    test('keeps /config.js on its own revalidating directive', async () => {
      const get = registerWithRootFiles();
      const response = await get('/%63onfig.js');

      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('no-cache');
      expect(await response.text()).toBe(RUNTIME_CONFIG_JS);
    });

    test('serves the shell for an encoded /index.html rather than as a plain asset', async () => {
      const get = registerWithRootFiles();
      const response = await get('/index%2ehtml');

      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('no-cache');
      expect(await response.text()).toBe(INDEX_HTML);
    });

    test('does not resolve an encoded traversal onto a manifest entry', async () => {
      const get = registerWithRootFiles();

      // `/assets/..%2fconfig.js` decodes to `/assets/../config.js`, which is not
      // a manifest key, so there is nothing to serve and nothing to escape into.
      expect((await get('/assets/..%2fconfig.js')).status).toBe(404);
      expect((await get('/config.js%00')).status).toBe(404);
    });
  });

  test('does not shadow mounted wildcard routes such as Better Auth /api/auth/*', async () => {
    // Reproduces the binary-smoke regression: Better Auth mounts /api/auth/*
    // as a wildcard on a prefixed sub-instance (routes/auth.ts). A root
    // app.get('/*') intercepts it; the explicit-route + onError design must
    // let the mounted handler win.
    registerEmbeddedFrontend({
      '/index.html': join(assetDir, 'index.html'),
      '/assets/index-AbCd1234.js': join(assetDir, 'index-AbCd1234.js'),
    });
    const app = new Elysia().group('/api', (api) =>
      api.group('/auth', (auth) => auth.all('/*', () => new Response('auth-handler')))
    );
    registerFrontend(app as unknown as App, '/nonexistent-frontend-dir');

    const response = await app.handle(new Request('http://localhost/api/auth/get-session'));
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('auth-handler');
  });

  test('ignores the filesystem frontend directory entirely', async () => {
    registerEmbeddedFrontend({ '/index.html': join(assetDir, 'index.html') });
    // A stale sidecar directory with a different index must never be served.
    const staleDir = mkdtempSync(join(tmpdir(), 'stale-public-'));
    writeFileSync(join(staleDir, 'index.html'), '<html>STALE</html>');
    try {
      const get = buildApp(staleDir);
      expect(await (await get('/')).text()).toBe(INDEX_HTML);
    } finally {
      removeFixtureDirSync({ role: 'frontend-static', path: staleDir });
    }
  });
});

describe('registerFrontend from the filesystem', () => {
  /**
   * The source/`npm install` path, where assets come off disk instead of the
   * embedded manifest. Its precedence is pinned separately from the embedded
   * one, so a plugin swap has to keep every outcome below identical.
   *
   * These drive the app with `app.handle()`, which resolves routes differently
   * from a listening server — see the `.listen()` suite below for the class of
   * bug that is invisible here.
   */
  async function buildFilesystemApp(): Promise<(path: string) => Promise<Response>> {
    const frontendDir = mkdtempSync(join(tmpdir(), 'fs-frontend-'));
    mkdirSync(join(frontendDir, 'assets'), { recursive: true });
    writeFileSync(join(frontendDir, 'index.html'), INDEX_HTML);
    writeFileSync(join(frontendDir, 'assets', 'index-AbCd1234.js'), ASSET_JS);
    writeFileSync(
      join(frontendDir, BUILD_STATE_FILE),
      JSON.stringify({ apiUrl: 'https://secret.example.test', mode: 'dev' })
    );

    const uploadsDir = mkdtempSync(join(tmpdir(), 'fs-uploads-'));
    writeFileSync(join(uploadsDir, 'photo.png'), UPLOAD_BYTES);

    const app = new Elysia()
      .onError(NotFound, ({ request }) => frontendNotFound(request))
      .use(createUploadedFileRoutes(uploadsDir))
      .use(new Elysia({ prefix: '/api' }).use(errorHandler).get('/health', () => ({ ok: true })));
    registerFrontend(app as unknown as App, frontendDir);

    // Finish mounted plugins before issuing in-process requests.
    await app.modules;

    temporaryDirs.push(frontendDir, uploadsDir);
    return (path: string) => app.handle(new Request(`http://localhost${path}`));
  }

  test('serves index.html at / with no-cache', async () => {
    const get = await buildFilesystemApp();
    const response = await get('/');

    // Every build renames the bundles the shell points at, so a cached shell
    // would request scripts that no longer exist and render a blank page.
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/html');
    expect(response.headers.get('cache-control')).toBe('no-cache');
    expect(await response.text()).toBe(INDEX_HTML);
  });

  test('serves a hashed disk asset with immutable caching', async () => {
    const get = await buildFilesystemApp();
    const response = await get('/assets/index-AbCd1234.js');

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect(response.headers.get('content-type')).toStartWith('text/javascript');
    expect(await response.text()).toBe(ASSET_JS);
  });

  test('does not serve the internal build state', async () => {
    const get = await buildFilesystemApp();
    // The percent-encoded spelling is the point: the guard compares the decoded
    // path, so an encoded first character must not walk around it.
    for (const path of [BUILD_STATE_URL_PATH, '/.%62uild-state.json']) {
      const response = await get(path);
      expect(response.status).toBe(404);
      expect(await response.text()).not.toContain('secret.example.test');
    }
  });

  test('404s an unhashed file that disappeared after boot', async () => {
    const frontendDir = mkdtempSync(join(tmpdir(), 'fs-frontend-'));
    temporaryDirs.push(frontendDir);
    writeFileSync(join(frontendDir, 'index.html'), INDEX_HTML);
    writeFileSync(join(frontendDir, 'favicon.ico'), UPLOAD_BYTES);

    const app = new Elysia().onError(NotFound, ({ request }) => frontendNotFound(request));
    registerFrontend(app as unknown as App, frontendDir);
    await app.modules;
    const get = (path: string) => app.handle(new Request(`http://localhost${path}`));

    expect((await get('/favicon.ico')).status).toBe(200);

    // The file resolved on a previous request, but `build.ts` publishes
    // `dist/` by rename, so there is a window with nothing at the path — and
    // the binary build sets `dist/` aside before rebuilding. A request in that
    // window used to throw ENOENT out of the handler and answer 500.
    rmSync(join(frontendDir, 'favicon.ico'));
    expect((await get('/favicon.ico')).status).toBe(404);
  });

  test('boots past a dist entry that cannot be stat-ed', () => {
    const frontendDir = mkdtempSync(join(tmpdir(), 'fs-frontend-'));
    temporaryDirs.push(frontendDir);
    writeFileSync(join(frontendDir, 'index.html'), INDEX_HTML);
    symlinkSync(join(frontendDir, 'never-written.txt'), join(frontendDir, 'dangling.txt'));

    // Enumerating the directory is boot work, so a throw here does not degrade
    // to the API-only branch — it stops the server from starting at all.
    const app = new Elysia();
    expect(() => registerFrontend(app as unknown as App, frontendDir)).not.toThrow();
  });

  test('serves a real upload and 404s a missing one without the SPA shell', async () => {
    const get = await buildFilesystemApp();

    const served = await get('/uploads/photo.png');
    expect(served.status).toBe(200);
    expect(await served.text()).toBe(UPLOAD_BYTES);

    // `/uploads/*` is its own route and sits in `isSpaRoute`'s exclusions.
    // A missing upload must stay a 404: answering it with the SPA shell would
    // hand an <html> document to an <img> tag.
    const missing = await get('/uploads/missing.png');
    expect(missing.status).toBe(404);
    expect(await missing.text()).not.toBe(INDEX_HTML);
  });

  test('never claims API, asset, or scalar paths for the SPA', async () => {
    const get = await buildFilesystemApp();

    expect((await get('/api/health')).status).toBe(200);
    for (const path of ['/api', '/api/nope', '/%61pi/nope']) {
      await expectJsonNotFound(await get(path));
    }
    for (const path of ['/assets/missing.js', '/%61ssets/missing.js', '/scalar']) {
      const response = await get(path);
      expect(response.status).toBe(404);
      expect(await response.text()).not.toBe(INDEX_HTML);
    }
  });

  test('serves SPA deep links with 200, matching the embedded branch', async () => {
    const get = await buildFilesystemApp();

    // This used to answer 404-with-the-shell here and 200 in the embedded
    // branch: the framework's NOT_FOUND status leaked onto the `Response` the
    // fallback returned, so every SPA deep link on a source or `npm install`
    // deployment reported 404 to uptime checks and crawlers while rendering
    // fine in a browser. A returned `Response` now carries its own status, so
    // both deployment shapes answer 200 and the divergence is gone.
    //
    // Kept as an explicit assertion rather than deleted: the two branches
    // agreeing is the property worth holding, and it was reached by a framework
    // behavior change rather than by a decision recorded here.
    for (const path of ['/settings', '/index.html']) {
      const response = await get(path);
      expect(response.status).toBe(200);
      expect(await response.text()).toBe(INDEX_HTML);
    }
  });
});

describe('registerFrontend from the filesystem, over a listening server', () => {
  /**
   * `app.handle()` and `app.listen()` do not resolve routes the same way, and
   * only the second one is what a browser talks to. Elysia promotes routes into
   * Bun's native table on `.listen()`, and there a root `GET /*` outranks
   * `.all('/*')` wildcards anywhere in the app — at the root, inside a `.group()`
   * and inside a mounted prefixed instance alike — while leaving both literal
   * routes and `.get('/*')` wildcards matching.
   *
   * `staticPlugin({ prefix: '/' })` used to register exactly that (it only skips
   * the wildcard when `alwaysStatic` is on, which keys off
   * `NODE_ENV === 'production'` — never set in this repo). Better Auth is
   * mounted as `.all('/*')` in `routes/auth.ts`, so every path under
   * `/api/auth/` except the literal `/ok` answered 404 on a real server while
   * every `handle()`-driven test stayed green. Hence a suite that binds a port.
   */
  const SHADOWED_SHAPE = '/api/auth';
  const SURVIVING_SHAPE = '/images';

  async function startFilesystemServer(
    assetsAtBoot = true,
    frontendDir = mkdtempSync(join(tmpdir(), 'listen-frontend-'))
  ): Promise<{
    get: (path: string, headers?: Record<string, string>) => Promise<Response>;
    origin: string;
    frontendDir: string;
    uploadsDir: string;
    stop: () => Promise<void>;
  }> {
    writeFileSync(join(frontendDir, 'index.html'), INDEX_HTML);
    writeFileSync(join(frontendDir, 'favicon.ico'), UPLOAD_BYTES);
    writeFileSync(join(frontendDir, BUILD_STATE_FILE), '{"apiUrl":"https://secret.example.test"}');
    if (assetsAtBoot) {
      mkdirSync(join(frontendDir, 'assets'), { recursive: true });
      writeFileSync(join(frontendDir, 'assets', 'index-AbCd1234.js'), ASSET_JS);
    }
    temporaryDirs.push(frontendDir);

    // Stand-ins for the real routes, so the assertion is about routing
    // precedence rather than about Better Auth or the image store. The method
    // is the load-bearing part: `.all` is the shape that broke, `.get` is the
    // control that never did, so the guard cannot pass for the wrong reason.
    const app = new Elysia().onError(NotFound, ({ request }) => frontendNotFound(request));
    app.use(
      new Elysia({ prefix: '/api' }).group('/auth', (auth) =>
        auth.all('/*', { parse: 'none' }, fakeMountedAuthHandler)
      )
    );
    app.get(`${SURVIVING_SHAPE}/*`, ({ path }) => `wildcard:${path}`);
    // The real uploads route, so its wildcard shares the native table with the
    // shapes above exactly as it does in `app.ts`.
    const uploadsDir = mkdtempSync(join(tmpdir(), 'listen-uploads-'));
    temporaryDirs.push(uploadsDir);
    app.use(createUploadedFileRoutes(uploadsDir));
    registerFrontend(app as unknown as App, frontendDir);
    await app.modules;

    app.listen({ hostname: '127.0.0.1', port: 0, reusePort: false });
    const origin = `http://127.0.0.1:${app.server?.port}`;
    return {
      get: (path: string, headers?: Record<string, string>) =>
        fetch(`${origin}${path}`, { headers }),
      origin,
      frontendDir,
      uploadsDir,
      stop: async () => {
        await app.stop();
      },
    };
  }

  test('leaves every other wildcard route reachable', async () => {
    const server = await startFilesystemServer();
    try {
      for (const prefix of [SHADOWED_SHAPE, SURVIVING_SHAPE]) {
        const path = `${prefix}/get-session`;
        const response = await server.get(path);

        expect(response.status).toBe(200);
        expect(await response.text()).toBe(`wildcard:${path}`);
      }
    } finally {
      await server.stop();
    }
  });

  test('reaches the mounted auth wildcard for GET and POST over a real listener', async () => {
    const server = await startFilesystemServer();
    try {
      for (const [method, suffix] of [
        ['GET', 'get-session'],
        ['POST', 'sign-in/email'],
        ['POST', 'sign-up/email'],
      ]) {
        const path = `${SHADOWED_SHAPE}/${suffix}`;
        const response = await fetch(`${server.origin}${path}`, { method });
        expect(response.status).toBe(200);
        expect(await response.text()).toBe(`wildcard:${path}`);
      }
    } finally {
      await server.stop();
    }
  });

  test('serves hashed disk assets with immutable caching and JavaScript MIME over a real listener', async () => {
    const server = await startFilesystemServer();
    try {
      for (const path of [
        '/assets/index-AbCd1234.js',
        '/%61ssets/index-AbCd1234.js',
        '/assets/index-AbCd1234%2ejs',
      ]) {
        const response = await server.get(path);
        const body = await response.text();
        expect(response.status).toBe(200);
        expect(response.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
        expect(response.headers.get('content-type')).toStartWith('text/javascript');
        expect(body).toBe(ASSET_JS);
      }
    } finally {
      await server.stop();
    }
  });

  test('serves an upload written after listen, and 404s a missing one', async () => {
    const server = await startFilesystemServer();
    try {
      writeFileSync(join(server.uploadsDir, 'photo.png'), UPLOAD_BYTES);

      const served = await server.get('/uploads/photo.png');
      expect(`${served.status} ${await served.text()}`).toBe(`200 ${UPLOAD_BYTES}`);

      const missing = await server.get('/uploads/missing.png');
      expect(missing.status).toBe(404);
      expect(await missing.text()).not.toBe(INDEX_HTML);
    } finally {
      await server.stop();
    }
  });

  test('answers HEAD with the headers GET sends and no body', async () => {
    const server = await startFilesystemServer();
    try {
      for (const path of [
        '/',
        '/index.html',
        '/settings/agents',
        '/library/my-skill.md',
        '/favicon.ico',
        '/assets/index-AbCd1234.js',
      ]) {
        const get = await server.get(path);
        await get.text();
        const head = await fetch(`${server.origin}${path}`, { method: 'HEAD' });
        expect(`HEAD ${path} -> ${head.status}`).toBe(`HEAD ${path} -> 200`);
        expect(await head.text(), `HEAD ${path} body`).toBe('');
        for (const name of ['content-type', 'content-length', 'cache-control', 'etag']) {
          expect(`HEAD ${path} ${name}: ${head.headers.get(name)}`).toBe(
            `HEAD ${path} ${name}: ${get.headers.get(name)}`
          );
        }
        expect(head.headers.get('etag'), `HEAD ${path} ETag`).not.toBeNull();
      }
    } finally {
      await server.stop();
    }
  });

  test('answers a conditional HEAD with 304 and the validators', async () => {
    const server = await startFilesystemServer();
    try {
      for (const path of ['/', '/favicon.ico', '/assets/index-AbCd1234.js']) {
        const etag = (await fetch(`${server.origin}${path}`, { method: 'HEAD' })).headers.get(
          'etag'
        );
        expect(etag, `HEAD ${path} ETag`).not.toBeNull();
        const cached = await fetch(`${server.origin}${path}`, {
          method: 'HEAD',
          headers: { 'If-None-Match': etag ?? '' },
        });
        expect(`HEAD ${path} -> ${cached.status}`).toBe(`HEAD ${path} -> 304`);
        expect(cached.headers.get('etag')).toBe(etag);
      }
    } finally {
      await server.stop();
    }
  });

  test('does not answer HEAD for missing, private or API-owned paths with a frontend file', async () => {
    const server = await startFilesystemServer();
    try {
      for (const path of [
        '/missing.png',
        '/assets/missing-AbCd1234.js',
        BUILD_STATE_URL_PATH,
        '/api/unknown.json',
      ]) {
        const head = await fetch(`${server.origin}${path}`, { method: 'HEAD' });
        expect(`HEAD ${path} -> ${head.status}`).toBe(`HEAD ${path} -> 404`);
      }
    } finally {
      await server.stop();
    }
  });

  test('answers HEAD for an upload with the headers GET sends and no body', async () => {
    const server = await startFilesystemServer();
    try {
      writeFileSync(join(server.uploadsDir, 'photo.png'), UPLOAD_BYTES);

      const head = await fetch(`${server.origin}/uploads/photo.png`, { method: 'HEAD' });
      expect(`${head.status} ${await head.text()}`).toBe('200 ');
      expect(head.headers.get('etag'), 'HEAD upload ETag').not.toBeNull();
      expect(head.headers.get('content-length')).toBe(String(UPLOAD_BYTES.length));

      const missing = await fetch(`${server.origin}/uploads/missing.png`, { method: 'HEAD' });
      expect(missing.status).toBe(404);
    } finally {
      await server.stop();
    }
  });

  test('serves the shell, a root file, and a hashed asset', async () => {
    const server = await startFilesystemServer();
    try {
      for (const path of ['/', '/settings/agents']) {
        const response = await server.get(path);
        expect(response.status).toBe(200);
        expect(await response.text()).toBe(INDEX_HTML);
      }

      // Unhashed root files get their own route; without one they would fall
      // through to the SPA shell and hand an <html> document to a <link> tag.
      const icon = await server.get('/favicon.ico');
      expect(icon.status).toBe(200);
      expect(await icon.text()).toBe(UPLOAD_BYTES);

      const asset = await server.get('/assets/index-AbCd1234.js');
      expect(asset.status).toBe(200);
      expect(await asset.text()).toBe(ASSET_JS);

      const missing = await server.get('/assets/missing.js');
      expect(missing.status).toBe(404);
      expect(await missing.text()).not.toBe(INDEX_HTML);
    } finally {
      await server.stop();
    }
  });

  test('serves a root file when its extension is percent-encoded', async () => {
    const server = await startFilesystemServer();
    try {
      const response = await server.get('/favicon%2eico');

      expect(response.status).toBe(200);
      expect(await response.text()).toBe(UPLOAD_BYTES);
    } finally {
      await server.stop();
    }
  });

  test('serves unhashed root files with the cache headers the static plugin used to add', async () => {
    const server = await startFilesystemServer();
    try {
      // `staticPlugin({ prefix: '/' })` gave these files max-age=86400, an
      // ETag and a 304 short-circuit; the per-file routes that replaced the
      // wildcard must not silently drop that.
      const first = await server.get('/favicon.ico');
      expect(first.status).toBe(200);
      expect(first.headers.get('cache-control')).toBe('public, max-age=86400');
      const etag = first.headers.get('etag');
      expect(etag).not.toBeNull();

      const revalidated = await server.get('/favicon.ico', { 'If-None-Match': etag as string });
      expect(revalidated.status).toBe(304);
      expect(await revalidated.text()).toBe('');

      const changed = await server.get('/favicon.ico', { 'If-None-Match': '"stale"' });
      expect(changed.status).toBe(200);
      expect(await changed.text()).toBe(UPLOAD_BYTES);
    } finally {
      await server.stop();
    }
  });

  test('serves an asset written after startup', async () => {
    const server = await startFilesystemServer();
    try {
      // Every rebuild renames the bundle, so `/assets/*` has to resolve from
      // disk per request. Pinning routes at boot would make the dev server
      // serve a 404 for the very bundle its own watcher just produced.
      writeFileSync(join(server.frontendDir, 'assets', 'index-Rebuilt1.js'), ASSET_JS);

      const response = await server.get('/assets/index-Rebuilt1.js');
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
      expect(response.headers.get('content-type')).toStartWith('text/javascript');
      expect(await response.text()).toBe(ASSET_JS);
    } finally {
      await server.stop();
    }
  });

  test('serves an assets directory first created after startup with immutable caching', async () => {
    const server = await startFilesystemServer(false);
    try {
      mkdirSync(join(server.frontendDir, 'assets'));
      writeFileSync(join(server.frontendDir, 'assets', 'index-Rebuilt1.js'), ASSET_JS);

      const response = await server.get('/assets/index-Rebuilt1.js');
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
      expect(await response.text()).toBe(ASSET_JS);
    } finally {
      await server.stop();
    }
  });

  test('serves config.js with revalidation rather than a day-long cache', async () => {
    const server = await startFilesystemServer();
    try {
      // config.js is the one unhashed file a deployer edits — it carries the
      // runtime API base URL for a split deployment. At the 86400 the other
      // unhashed files get, correcting a wrong URL would leave clients using
      // the old one for a day with nothing to point at.
      //
      // This is the disk branch. The compiled binary reaches the same directive
      // through `serveEmbeddedFile`, a different call site, which
      // `scripts/test-build.ts` pins separately — validator included.
      writeFileSync(join(server.frontendDir, 'config.js'), RUNTIME_CONFIG_JS);

      const response = await server.get('/config.js');
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('no-cache');
      expect(await response.text()).toBe(RUNTIME_CONFIG_JS);

      const encodedPath = await server.get('/%63onfig.js');
      expect(encodedPath.status).toBe(200);
      expect(encodedPath.headers.get('cache-control')).toBe('no-cache');
      expect(await encodedPath.text()).toBe(RUNTIME_CONFIG_JS);

      // Still validator-backed, so revalidating costs a 304 and not a resend.
      const etag = response.headers.get('etag');
      expect(etag).not.toBeNull();
      const revalidated = await server.get('/config.js', { 'If-None-Match': etag as string });
      expect(revalidated.status).toBe(304);
    } finally {
      await server.stop();
    }
  });

  test('leaves every other unhashed root file on the long cache', async () => {
    const server = await startFilesystemServer();
    try {
      // The config.js carve-out must be exactly one file: an icon that started
      // revalidating on every navigation would be a silent regression.
      const response = await server.get('/favicon.ico');
      expect(response.headers.get('cache-control')).toBe('public, max-age=86400');
    } finally {
      await server.stop();
    }
  });

  test('serves a root file added to public/ after startup', async () => {
    const server = await startFilesystemServer();
    try {
      // The dev watcher rebuilds on every save, so the set of unhashed root
      // files changes while the server is up. Enumerating it once at boot meant
      // a new `public/` file had no route, fell through to the SPA fallback,
      // and came back as index.html at 200 text/html — an HTML document handed
      // to an <img> or <link>, failing with nothing in the server log.
      writeFileSync(join(server.frontendDir, 'logo.svg'), UPLOAD_BYTES);

      const response = await server.get('/logo.svg');
      expect(response.status).toBe(200);
      expect(await response.text()).toBe(UPLOAD_BYTES);
      expect(response.headers.get('content-type')).not.toBe('text/html');
      expect(response.headers.get('cache-control')).toBe('public, max-age=86400');
    } finally {
      await server.stop();
    }
  });

  test('404s literal and encoded root files that do not exist instead of serving the shell', async () => {
    const server = await startFilesystemServer();
    try {
      for (const path of ['/never-built.svg', '/never-built%2esvg']) {
        const response = await server.get(path);

        // The failure this replaces was silent: a 200 HTML shell. A 404 is the
        // one answer a browser and a maintainer can both act on.
        expect(response.status).toBe(404);
        expect(await response.text()).not.toBe(INDEX_HTML);
      }
    } finally {
      await server.stop();
    }
  });

  test('still serves the shell for a deep link whose last segment is dotted', async () => {
    const server = await startFilesystemServer();
    try {
      // `/library/$resourceKey` accepts a dotted key, so a nested dotted path is
      // a real SPA route. Only root-level file requests are taken away from the
      // shell; claiming every dotted path would 404 routes that work today.
      const response = await server.get('/library/my-skill.md');

      expect(response.status).toBe(200);
      expect(await response.text()).toBe(INDEX_HTML);
    } finally {
      await server.stop();
    }
  });

  test('revalidates the SPA shell instead of re-sending it on every navigation', async () => {
    const server = await startFilesystemServer();
    try {
      // `no-cache` means "revalidate before reuse", which needs a validator to
      // revalidate against. Without one the shell — the one document fetched on
      // every deep link and every hard refresh — was re-downloaded in full.
      const first = await server.get('/');
      expect(first.status).toBe(200);
      const etag = first.headers.get('etag');
      expect(etag).not.toBeNull();

      const revalidated = await server.get('/', { 'If-None-Match': etag as string });
      expect(revalidated.status).toBe(304);
      expect(await revalidated.text()).toBe('');

      const changed = await server.get('/', { 'If-None-Match': '"stale"' });
      expect(changed.status).toBe(200);
      expect(await changed.text()).toBe(INDEX_HTML);
    } finally {
      await server.stop();
    }
  });

  // Precompressed copies exist only inside a compiled binary. A directory
  // install serves the bytes it has, so a client that asks for Brotli still gets
  // identity — with no `Vary`, because nothing about the answer depends on it.
  test('answers identity whatever Accept-Encoding asks for', async () => {
    const server = await startFilesystemServer();
    try {
      for (const path of ['/', '/favicon.ico', '/assets/index-AbCd1234.js']) {
        const response = await fetch(`${server.origin}${path}`, {
          headers: { 'Accept-Encoding': 'br, gzip' },
          decompress: false,
        });
        expect(response.status).toBe(200);
        expect(response.headers.get('content-encoding')).toBeNull();
        expect(response.headers.get('vary')).toBeNull();
      }
    } finally {
      await server.stop();
    }
  });

  test('refuses to resolve a path that escapes the frontend directory', async () => {
    const server = await startFilesystemServer();
    try {
      // Unhashed files now resolve from the URL per request, so traversal is a
      // live concern rather than a theoretical one.
      //
      // Measured on Bun 1.4.0 and re-verified on 1.4.2, the URL parser handles
      // the two encodings differently: `/%2e%2e/x` is decoded *and* normalised
      // to `/x` before a handler sees it, but `/..%2fx` arrives verbatim. So
      // the second form is the one that actually reaches the resolver and the
      // one this pins — the resolver has to decode before it can reject,
      // because the `..` is not visible until then.
      const outside = join(server.frontendDir, '..', 'escaped-secret.txt');
      writeFileSync(outside, 'secret');
      // `removeFixtureDirSync({ role: 'frontend-static', path: ... })` in afterEach removes a
      // plain file just as happily as a directory.
      temporaryDirs.push(outside);

      const response = await server.get('/..%2fescaped-secret.txt');
      expect(response.status).toBe(404);
      expect(await response.text()).not.toBe('secret');
    } finally {
      await server.stop();
    }
  });

  test('404s literal and encoded asset traversal without exposing outside bytes', async () => {
    const server = await startFilesystemServer();
    try {
      const outsideName = `${basename(server.frontendDir)}-secret.txt`;
      const outside = join(server.frontendDir, '..', outsideName);
      const secret = 'outside frontend fixture bytes';
      writeFileSync(outside, secret);
      temporaryDirs.push(outside);
      for (const path of [
        `/assets/../${outsideName}`,
        `/assets/..%2f..%2f${outsideName}`,
        `/assets/%2e%2e%2f%2e%2e%2f${outsideName}`,
        `/assets/..%5c..%5c${outsideName}`,
        '/assets/index-AbCd1234.js%00',
      ]) {
        const response = await server.get(path);
        const body = await response.text();
        expect(response.status, body).toBe(404);
        expect(body).not.toContain(secret);
      }
    } finally {
      await server.stop();
    }
  });

  test('404s an asset symlink that points outside the frontend directory', async () => {
    const server = await startFilesystemServer();
    try {
      const outsideName = `${basename(server.frontendDir)}-secret.js`;
      const outside = join(server.frontendDir, '..', outsideName);
      const secret = 'outside symlink fixture bytes';
      writeFileSync(outside, secret);
      temporaryDirs.push(outside);
      symlinkSync(outside, join(server.frontendDir, 'assets', 'linked-AbCd1234.js'));
      const response = await server.get('/assets/linked-AbCd1234.js');
      const body = await response.text();
      expect(response.status, body).toBe(404);
      expect(body).not.toContain(secret);
    } finally {
      await server.stop();
    }
  });

  test.each(['symlink', 'hardlink'])(
    '404s a %s alias for private build state inside the frontend directory',
    async (kind) => {
      const server = await startFilesystemServer();
      try {
        const state = join(server.frontendDir, BUILD_STATE_FILE);
        const alias = join(server.frontendDir, 'assets', 'state-AbCd1234.json');
        if (kind === 'hardlink') linkSync(state, alias);
        else symlinkSync(state, alias);
        const response = await server.get('/assets/state-AbCd1234.json');
        const body = await response.text();
        expect(response.status, body).toBe(404);
        expect(body).not.toContain('secret.example.test');
      } finally {
        await server.stop();
      }
    }
  );

  test.each(['symlink', 'hardlink'])(
    'answers HEAD with 404 for a %s alias for private build state, as GET does',
    async (kind) => {
      const server = await startFilesystemServer();
      try {
        const state = join(server.frontendDir, BUILD_STATE_FILE);
        const alias = join(server.frontendDir, 'assets', 'state-AbCd1234.json');
        const shell = join(server.frontendDir, 'index.html');
        rmSync(shell);
        if (kind === 'hardlink') {
          linkSync(state, alias);
          linkSync(state, shell);
        } else {
          symlinkSync(state, alias);
          symlinkSync(state, shell);
        }
        for (const path of ['/assets/state-AbCd1234.json', BUILD_STATE_URL_PATH, ...SHELL_PATHS]) {
          const head = await fetch(`${server.origin}${path}`, { method: 'HEAD' });
          expect(`HEAD ${path} -> ${head.status}`).toBe(`HEAD ${path} -> 404`);
          expect(
            head.headers.get('etag'),
            `HEAD ${path} must not carry a build-state ETag`
          ).toBeNull();
        }
      } finally {
        await server.stop();
      }
    }
  );

  test.each(['symlink', 'hardlink'])(
    'serves an asset %s that stays inside the frontend directory and off private build state',
    async (kind) => {
      const server = await startFilesystemServer();
      try {
        const asset = join(server.frontendDir, 'assets', 'index-AbCd1234.js');
        const alias = join(server.frontendDir, 'assets', 'linked-AbCd1234.js');
        if (kind === 'hardlink') linkSync(asset, alias);
        else symlinkSync(asset, alias);
        const response = await server.get('/assets/linked-AbCd1234.js');
        expect(response.status).toBe(200);
        expect(response.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
        expect(await response.text()).toBe(ASSET_JS);
      } finally {
        await server.stop();
      }
    }
  );

  test('serves assets and the shell when private build state is absent', async () => {
    const server = await startFilesystemServer();
    try {
      rmSync(join(server.frontendDir, BUILD_STATE_FILE));
      const response = await server.get('/assets/index-AbCd1234.js');
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
      expect(await response.text()).toBe(ASSET_JS);
      for (const path of SHELL_PATHS) {
        const shell = await server.get(path);
        expect(shell.status).toBe(200);
        expect(shell.headers.get('cache-control')).toBe('no-cache');
        expect(await shell.text()).toBe(INDEX_HTML);
      }
    } finally {
      await server.stop();
    }
  });

  test('serves a release switched through the frontend directory link after startup', async () => {
    const releases = mkdtempSync(join(tmpdir(), 'frontend-releases-'));
    temporaryDirs.push(releases);
    const releaseA = join(releases, 'release-a');
    const releaseB = join(releases, 'release-b');
    const current = join(releases, 'current');
    mkdirSync(releaseA);
    mkdirSync(join(releaseB, 'assets'), { recursive: true });
    const nextIndex = `${INDEX_HTML}\n<!-- release B -->`;
    const nextAsset = `${ASSET_JS}; // release B`;
    writeFileSync(join(releaseB, 'index.html'), nextIndex);
    writeFileSync(join(releaseB, 'assets', 'index-ReleaseB.js'), nextAsset);
    writeFileSync(join(releaseB, 'favicon.ico'), UPLOAD_BYTES);
    // Junctions are directory links on Windows without the file-symlink privilege.
    symlinkSync(releaseA, current, 'junction');
    const server = await startFilesystemServer(true, current);
    try {
      const previous = await server.get('/');
      const previousEtag = previous.headers.get('etag') ?? '';
      expect(await previous.text()).toBe(INDEX_HTML);
      expect(previousEtag).not.toBe('');

      removeFixtureDirSync({ role: 'frontend-static', path: current });
      symlinkSync(releaseB, current, 'junction');
      const asset = await server.get('/assets/index-ReleaseB.js');
      const assetBody = await asset.text();
      expect(asset.status, assetBody).toBe(200);
      expect(asset.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
      expect(asset.headers.get('content-type')).toStartWith('text/javascript');
      expect(assetBody).toBe(nextAsset);
      expect((await server.get('/favicon.ico')).status).toBe(200);

      for (const path of SHELL_PATHS) {
        const shell = await server.get(path, { 'If-None-Match': previousEtag });
        expect(shell.status).toBe(200);
        expect(shell.headers.get('cache-control')).toBe('no-cache');
        expect(await shell.text()).toBe(nextIndex);
      }
      const currentShell = await server.get('/');
      const currentEtag = currentShell.headers.get('etag') ?? '';
      await currentShell.text();
      expect(currentEtag).not.toBe('');
      expect(currentEtag).not.toBe(previousEtag);
      const cached = await server.get('/settings', { 'If-None-Match': currentEtag });
      expect(cached.status).toBe(304);
      expect(await cached.text()).toBe('');
    } finally {
      await server.stop();
    }
  });

  test.each(['symlink', 'hardlink'])(
    '404s a shell %s alias for private build state',
    async (kind) => {
      const server = await startFilesystemServer();
      try {
        const index = join(server.frontendDir, 'index.html');
        const state = join(server.frontendDir, BUILD_STATE_FILE);
        rmSync(index);
        if (kind === 'hardlink') linkSync(state, index);
        else symlinkSync(state, index);
        for (const path of SHELL_PATHS) {
          const response = await server.get(path);
          const body = await response.text();
          expect(response.status, body).toBe(404);
          expect(body).not.toContain('secret.example.test');
        }
      } finally {
        await server.stop();
      }
    }
  );

  test('404s a shell link outside the frontend directory without exposing the fixture', async () => {
    const server = await startFilesystemServer();
    const outside = mkdtempSync(join(tmpdir(), 'outside-shell-fixture-'));
    temporaryDirs.push(outside);
    try {
      const outsideShell = join(outside, 'outside.html');
      const outsideBody = '<html>synthetic outside build fixture</html>';
      writeFileSync(outsideShell, outsideBody);
      const index = join(server.frontendDir, 'index.html');
      rmSync(index);
      symlinkSync(outsideShell, index);
      for (const path of SHELL_PATHS) {
        const response = await server.get(path);
        const body = await response.text();
        expect(response.status, body).toBe(404);
        expect(body).not.toContain(outsideBody);
      }
    } finally {
      await server.stop();
    }
  });

  test.each(['symlink', 'hardlink'])(
    'serves and revalidates a valid inside-directory shell %s',
    async (kind) => {
      const server = await startFilesystemServer();
      try {
        const linkedShell = join(server.frontendDir, 'linked-shell.txt');
        const body = `${INDEX_HTML}\n<!-- linked shell -->`;
        writeFileSync(linkedShell, body);
        const index = join(server.frontendDir, 'index.html');
        rmSync(index);
        if (kind === 'hardlink') linkSync(linkedShell, index);
        else symlinkSync(linkedShell, index);
        for (const path of SHELL_PATHS) {
          const response = await server.get(path);
          const etag = response.headers.get('etag') ?? '';
          expect(response.status).toBe(200);
          expect(response.headers.get('content-type')).toBe('text/html');
          expect(response.headers.get('cache-control')).toBe('no-cache');
          expect(await response.text()).toBe(body);
          expect(etag).not.toBe('');
          const cached = await server.get(path, { 'If-None-Match': etag });
          expect(cached.status).toBe(304);
          expect(await cached.text()).toBe('');
        }
      } finally {
        await server.stop();
      }
    }
  );

  test('rejects a shell alias when private build state first appears after startup', async () => {
    const server = await startFilesystemServer();
    try {
      const state = join(server.frontendDir, BUILD_STATE_FILE);
      rmSync(state);
      const before = await server.get('/settings');
      expect(before.status).toBe(200);
      expect(await before.text()).toBe(INDEX_HTML);
      linkSync(join(server.frontendDir, 'index.html'), state);
      writeFileSync(state, '{"apiUrl":"https://new-private.example.test"}');
      for (const path of SHELL_PATHS) {
        const response = await server.get(path);
        const body = await response.text();
        expect(response.status, body).toBe(404);
        expect(body).not.toContain('new-private.example.test');
      }
    } finally {
      await server.stop();
    }
  });
});

describe('registerFrontend with embedded assets, over a listening server', () => {
  /**
   * The embedded branch is the shipped binary. `.listen()` promotes routes into Bun's native
   * table, which `app.handle()` never consults, so only a real listener shows that the fallback
   * answers assets and leaves mounted wildcards alone.
   */
  async function startEmbeddedServer(): Promise<{
    get: (path: string, headers?: Record<string, string>) => Promise<Response>;
    stop: () => Promise<void>;
  }> {
    writeFileSync(join(assetDir, 'favicon.ico'), UPLOAD_BYTES);
    writeFileSync(join(assetDir, 'config.js'), RUNTIME_CONFIG_JS);
    registerEmbeddedFrontend({
      '/index.html': join(assetDir, 'index.html'),
      '/assets/index-AbCd1234.js': join(assetDir, 'index-AbCd1234.js'),
      '/favicon.ico': join(assetDir, 'favicon.ico'),
      '/config.js': join(assetDir, 'config.js'),
    });

    const app = new Elysia().onError(NotFound, ({ request }) => frontendNotFound(request));
    registerFrontend(app as unknown as App, '/nonexistent-frontend-dir');
    await app.modules;

    app.listen({ hostname: '127.0.0.1', port: 0, reusePort: false });
    const origin = `http://127.0.0.1:${app.server?.port}`;
    return {
      get: (path: string, headers?: Record<string, string>) =>
        fetch(`${origin}${path}`, { headers }),
      stop: async () => {
        await app.stop();
      },
    };
  }

  test('revalidates embedded root files against their content hash', async () => {
    const server = await startEmbeddedServer();
    try {
      const first = await server.get('/favicon.ico');
      expect(first.status).toBe(200);
      const etag = first.headers.get('etag');
      expect(etag).toBe(contentEtag(UPLOAD_BYTES));

      const revalidated = await server.get('/favicon.ico', { 'If-None-Match': etag as string });
      expect(revalidated.status).toBe(304);

      // Hashed assets stay validator-free: `immutable` means a browser never
      // revalidates them, so an ETag would be dead weight on every response.
      const hashed = await server.get('/assets/index-AbCd1234.js');
      expect(hashed.status).toBe(200);
      expect(hashed.headers.get('etag')).toBeNull();
    } finally {
      await server.stop();
    }
  });

  test('revalidates the embedded shell against its content hash', async () => {
    const server = await startEmbeddedServer();
    try {
      const first = await server.get('/');
      expect(first.status).toBe(200);
      const etag = first.headers.get('etag');
      expect(etag).toBe(contentEtag(INDEX_HTML));

      const revalidated = await server.get('/', { 'If-None-Match': etag as string });
      expect(revalidated.status).toBe(304);
      expect(await revalidated.text()).toBe('');

      // The old build's validator must miss, not 304 — that miss is what makes
      // a browser fetch the new shell after a binary upgrade.
      const upgraded = await server.get('/', { 'If-None-Match': '"71f-0"' });
      expect(upgraded.status).toBe(200);
      expect(await upgraded.text()).toBe(INDEX_HTML);
    } finally {
      await server.stop();
    }
  });

  test('serves a root file whose extension is percent-encoded', async () => {
    const server = await startEmbeddedServer();
    try {
      const response = await server.get('/favicon%2eico');

      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('public, max-age=86400');
      expect(await response.text()).toBe(UPLOAD_BYTES);
    } finally {
      await server.stop();
    }
  });

  test('keeps an encoded /config.js on its revalidating directive', async () => {
    const server = await startEmbeddedServer();
    try {
      const response = await server.get('/%63onfig.js');

      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('no-cache');
      expect(await response.text()).toBe(RUNTIME_CONFIG_JS);
    } finally {
      await server.stop();
    }
  });

  test('still 404s an encoded path that names no embedded file', async () => {
    const server = await startEmbeddedServer();
    try {
      expect((await server.get('/never-built%2esvg')).status).toBe(404);
      expect((await server.get('/assets/..%2fconfig.js')).status).toBe(404);
    } finally {
      await server.stop();
    }
  });
});

describe('registerFrontend without embedded assets', () => {
  test('keeps the API-only 404 behaviour when no frontend directory exists', async () => {
    const get = buildApp();
    const response = await get('/anything');

    expect(response.status).toBe(404);
    expect(await response.text()).toBe('Frontend not found. API is running.');
  });

  test('keeps API routes reachable in API-only mode', async () => {
    const app = new Elysia().group('/api', (api) => api.get('/health', () => ({ ok: true })));
    registerFrontend(app as unknown as App, '/nonexistent-frontend-dir');

    const healthy = await app.handle(new Request('http://localhost/api/health'));
    expect(healthy.status).toBe(200);
    expect(await healthy.json()).toEqual({ ok: true });

    const root = await app.handle(new Request('http://localhost/'));
    expect(root.status).toBe(404);
    expect(await root.text()).toBe('Frontend not found. API is running.');
  });

  test('leaves unknown API paths to the JSON error handler in API-only mode', async () => {
    // Same seating as `app.ts`: the SPA/API-only fallback is registered on the
    // outer instance, ahead of the API plugin's `errorHandler`. If the fallback
    // claims `/api/*`, that outer handler answers first and the JSON 404 never
    // runs.
    const app = new Elysia()
      .onError(NotFound, ({ request }) => frontendNotFound(request))
      .use(new Elysia({ prefix: '/api' }).use(errorHandler).get('/health', () => ({ ok: true })));
    registerFrontend(app as unknown as App, '/nonexistent-frontend-dir');

    // `/uploads`, `/images` and `/scalar` are API-owned too, so an unknown path
    // under any of them is the error handler's to answer. `%E0%A4` is a
    // malformed escape — undecodable, and so still not the fallback's to claim.
    // Answering that one with the plaintext body is the regression this pins.
    for (const path of [
      '/api',
      '/api/nope',
      '/%61pi/nope',
      '/uploads/nope',
      '/scalar/nope',
      '/api/chats/%E0%A4',
    ]) {
      const missing = await app.handle(new Request(`http://localhost${path}`));
      await expectJsonNotFound(missing);
    }

    const root = await app.handle(new Request('http://localhost/'));
    expect(root.status).toBe(404);
    expect(await root.text()).toBe('Frontend not found. API is running.');
  });
});
