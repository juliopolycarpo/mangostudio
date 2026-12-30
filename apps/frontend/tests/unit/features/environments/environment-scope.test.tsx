/**
 * Scoping the umbrella to one machine: the picker only appears when there is a
 * choice, switching machines switches the dataset outright, and an environment
 * that cannot answer says so instead of spinning forever.
 */

import { describe, expect, it } from 'bun:test';

import type { Environment } from '@mangostudio/shared/environments';
import { LOCAL_ENVIRONMENT_ID } from '@mangostudio/shared/environments';
import { en } from '@mangostudio/shared/i18n';
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from '@tanstack/react-router';
import userEvent from '@testing-library/user-event';
import type { FunctionComponent } from 'react';

import { RuntimesPage } from '../../../../src/features/environments/components/RuntimesPage';
import {
  environmentScopeRoute,
  validateEnvironmentSearch,
} from '../../../../src/features/environments/use-environment-scope';
import {
  act,
  flushAsyncRender,
  render,
  screen,
  waitFor,
  within,
} from '../../../support/harness/render';
import { chooseOption } from '../../../support/harness/select';
import { createFetchScenario } from '../../../support/mocks/create-fetch-scenario';
import { installation, installRecipe, runtimeStatus } from './fixtures';

function manifest(overrides: { probing?: boolean; shells?: readonly string[] } = {}) {
  return {
    platform: 'linux',
    arch: 'x64',
    pathStyle: 'posix' as const,
    homeDir: '/home/dev',
    shells: (overrides.shells ?? ['bash']) as never,
    git: { available: true },
    features: {
      tools: true,
      git: true,
      probing: overrides.probing ?? true,
      mcp: true,
      library: false,
      checkpoints: true,
    },
  };
}

function environment(
  overrides: Partial<Environment> & Pick<Environment, 'id' | 'name'>
): Environment {
  return {
    transportKind: 'wsl',
    config: {},
    enabled: true,
    allowInstalls: false,
    virtual: false,
    createdAt: 0,
    updatedAt: 0,
    status: { state: 'connected', manifest: manifest() },
    ...overrides,
  };
}

const LOCAL = environment({
  id: 'local',
  name: 'Local',
  transportKind: 'in-process',
  virtual: true,
});

/** Mounts the toolchains page under a router that owns the scope search param. */
async function renderRuntimesPage(initialPath = '/environments/runtimes') {
  const rootRoute = createRootRoute({ component: Outlet });
  const page = createRoute({
    getParentRoute: () => rootRoute,
    path: 'environments/runtimes',
    validateSearch: validateEnvironmentSearch,
    component: RuntimesPage as FunctionComponent,
  });
  const catchAll = createRoute({
    getParentRoute: () => rootRoute,
    path: '$',
    component: Outlet,
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([page, catchAll]),
    history: createMemoryHistory({ initialEntries: [initialPath] }),
  });

  // The test router is deliberately not the app's registered route tree, so its
  // type does not line up with the provider's registered one.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- unregistered test-only route tree
  const result = render(<RouterProvider router={router as any} />);
  await act(async () => {
    await router.load();
  });
  return result;
}

function scenarioFor(environments: readonly Environment[]) {
  const scenario = createFetchScenario();
  scenario.install();
  scenario.respondWithJson('GET', '/api/environments', { body: environments });
  scenario.respondWithJson('GET', '/api/environments/install/recipes', { body: [] });
  scenario.respondWithJson('GET', '/api/environments/version-managers', { body: [] });
  scenario.respondWithJson('GET', '/api/environments/version-managers?environmentId=ubuntu', {
    body: [],
  });
  return scenario;
}

describe('environmentScopeRoute', () => {
  /**
   * The umbrella's landing page is the one tab that ignores the scope — it
   * never calls `useEnvironmentScope`, and its index route has no
   * `validateSearch`. Addressing a machine there would attach a param nothing
   * reads and leave the local machine's data under another machine's URL.
   */
  it('never addresses a machine at the overview', () => {
    expect(environmentScopeRoute('ubuntu').to).toBe('/environments/runtimes');
    expect(environmentScopeRoute(LOCAL_ENVIRONMENT_ID).to).toBe('/environments/runtimes');
  });

  it('leaves the default machine out of the URL', () => {
    expect(environmentScopeRoute('ubuntu').search).toEqual({ environmentId: 'ubuntu' });
    expect(environmentScopeRoute(LOCAL_ENVIRONMENT_ID).search).toEqual({});
  });
});

describe('environment-scoped toolchains', () => {
  it('hides the picker when the hub is the only machine', async () => {
    const scenario = scenarioFor([LOCAL]);
    scenario.respondWithJson('GET', '/api/environments/runtimes', { body: [] });

    await renderRuntimesPage();

    await waitFor(() => {
      expect(screen.getByText(en.environments.runtimes.description)).toBeInTheDocument();
    });
    expect(screen.queryByTestId('environment-scope-picker')).not.toBeInTheDocument();
    scenario.restore();
  });

  it('switches the dataset when another machine is picked', async () => {
    const ubuntu = environment({ id: 'ubuntu', name: 'Ubuntu' });
    const scenario = scenarioFor([LOCAL, ubuntu]);
    scenario.respondWithJson('GET', '/api/environments/runtimes', {
      body: [
        runtimeStatus({
          id: 'bun',
          installations: [installation({ path: '/hub/bun', version: '1.0.0', effective: true })],
          effective: installation({ path: '/hub/bun', version: '1.0.0', effective: true }),
        }),
      ],
    });
    scenario.respondWithJson('GET', '/api/environments/runtimes?environmentId=ubuntu', {
      body: [
        runtimeStatus({
          id: 'bun',
          installations: [installation({ path: '/wsl/bun', version: '9.9.9', effective: true })],
          effective: installation({ path: '/wsl/bun', version: '9.9.9', effective: true }),
        }),
      ],
    });

    await renderRuntimesPage();

    await waitFor(() => expect(screen.getByText('1.0.0')).toBeInTheDocument());
    const picker = await screen.findByTestId('environment-scope-picker');
    await userEvent.click(
      within(picker).getByRole('combobox', { name: en.environments.scope.label })
    );
    await userEvent.click(screen.getByRole('option', { name: 'Ubuntu' }));

    await waitFor(() => expect(screen.getByText('9.9.9')).toBeInTheDocument());
    expect(screen.queryByText('1.0.0')).not.toBeInTheDocument();
    scenario.restore();
  });

  it('leaves a running install chain on the machine it was confirmed for', async () => {
    const nvmRecipe = installRecipe({ id: 'nvm.install', runtimeId: 'nvm' });
    const nodeRecipe = installRecipe({
      id: 'nvm.node.install',
      runtimeId: 'node',
      action: 'use-version',
      inputKind: 'node-version',
      missingRequirements: ['nvm'],
    });
    const scenario = scenarioFor([LOCAL, environment({ id: 'ubuntu', name: 'Ubuntu' })]);
    for (const query of ['', '?environmentId=ubuntu']) {
      scenario
        .respondWithJson('GET', `/api/environments/runtimes${query}`, {
          body: [runtimeStatus({ id: 'node' })],
        })
        .respondWithJson('GET', `/api/environments/install/recipes${query}`, {
          body: [nvmRecipe, nodeRecipe],
        });
    }
    scenario
      .respondWithJson('POST', '/api/environments/install/prepare', {
        body: { preparationId: 'preparation', expiresAt: null, recipe: nvmRecipe },
      })
      .respondWithJson('POST', '/api/environments/install', {
        body: { runId: 'run-nvm', attached: false },
      });
    const respondWithScenario = scenario.fetchMock.getMockImplementation();
    if (!respondWithScenario) throw new Error('expected the scenario to answer requests');
    let installLog: ReadableStreamDefaultController<Uint8Array> | undefined;
    scenario.fetchMock.mockImplementation((input, init) => {
      const url = input instanceof Request ? input.url : input.toString();
      if (!url.endsWith('/install/run-nvm/log')) return respondWithScenario(input, init);
      const body = new ReadableStream<Uint8Array>({
        start: (controller) => {
          installLog = controller;
        },
      });
      return Promise.resolve(new Response(body, { status: 200 }));
    });
    const pick = async (name: string) => {
      await chooseOption(en.environments.scope.label, name);
      await waitFor(() =>
        expect(
          screen.getByRole('combobox', { name: en.environments.scope.label })
        ).toHaveTextContent(name)
      );
    };
    const installLabel = 'Install nvm, then Node.js';

    // Ubuntu is visited first, so coming back to it renders from the cache.
    await renderRuntimesPage('/environments/runtimes?environmentId=ubuntu');
    await screen.findByRole('button', { name: installLabel });
    await pick('Local');
    await userEvent.click(await screen.findByRole('button', { name: installLabel }));
    await screen.findAllByTestId('install-step');
    await userEvent.click(screen.getByRole('button', { name: en.environments.install.run }));
    await waitFor(() => expect(installLog).toBeDefined());

    await pick('Ubuntu');
    const consoleOnUbuntu = screen.queryByTestId('install-console');
    if (consoleOnUbuntu) {
      // Only a leaked run still reads this log; its exit would start the next step.
      const exit = { type: 'exit', code: 0, status: 'succeeded', truncated: false, durationMs: 1 };
      installLog?.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(exit)}\n\n`));
    }
    await flushAsyncRender();

    const installBodies = scenario.fetchMock.mock.calls
      .filter(([, init]) => init?.method === 'POST')
      .map(([, init]) => (typeof init?.body === 'string' ? init.body : ''));
    expect(installBodies.filter((body) => body.includes('ubuntu'))).toEqual([]);
    expect(consoleOnUbuntu).toBeNull();
    expect(screen.getByRole('button', { name: installLabel })).toBeEnabled();
    scenario.restore();
  });

  it('names a machine that does not report its toolchains instead of spinning', async () => {
    const locked = environment({
      id: 'ubuntu',
      name: 'Ubuntu',
      status: { state: 'connected', manifest: manifest({ probing: false }) },
    });
    const scenario = scenarioFor([LOCAL, locked]);
    scenario.respondWithJson('GET', '/api/environments/runtimes', { body: [] });

    await renderRuntimesPage('/environments/runtimes?environmentId=ubuntu');

    const notice = await screen.findByTestId('environment-scope-notice');
    expect(notice.dataset.reason).toBe('not-permitted');
    expect(screen.queryByTestId('environments-loading')).not.toBeInTheDocument();
    scenario.restore();
  });

  it('offers to connect a machine that is not connected rather than a generic retry', async () => {
    const offline = environment({
      id: 'ubuntu',
      name: 'Ubuntu',
      status: { state: 'disconnected' },
    });
    const scenario = scenarioFor([LOCAL, offline]);
    scenario.respondWithJson('GET', '/api/environments/runtimes', { body: [] });
    scenario.respondWithJson('GET', '/api/environments/runtimes?environmentId=ubuntu', {
      status: 503,
      body: { error: 'Runtime is unavailable.', code: 'INTERNAL' },
    });

    await renderRuntimesPage('/environments/runtimes?environmentId=ubuntu');

    const notice = await screen.findByTestId('environment-scope-notice');
    expect(notice.dataset.reason).toBe('disconnected');
    expect(screen.getByText(en.environments.scope.connect)).toBeInTheDocument();
    scenario.restore();
  });

  it('offers no Connect for a paired machine, which only its own runtime can connect', async () => {
    const offline = environment({
      id: 'ubuntu',
      name: 'Ubuntu',
      transportKind: 'websocket',
      status: { state: 'disconnected' },
    });
    const scenario = scenarioFor([LOCAL, offline]);
    scenario.respondWithJson('GET', '/api/environments/runtimes', { body: [] });

    await renderRuntimesPage('/environments/runtimes?environmentId=ubuntu');

    const notice = await screen.findByTestId('environment-scope-notice');
    expect(notice.dataset.reason).toBe('disconnected');
    expect(screen.queryByText(en.environments.scope.connect)).toBeNull();
    scenario.restore();
  });
});
