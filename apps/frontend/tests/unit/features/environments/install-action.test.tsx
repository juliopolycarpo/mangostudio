/**
 * InstallAction: a guard-blocked recipe degrades to a copyable command and
 * never issues an install request, a missing requirement becomes the chain that
 * satisfies it — or a sentence when nothing here can — and a run that finishes
 * keeps its console.
 */

import { beforeEach, describe, expect, it, jest } from 'bun:test';

import type { InstallStreamEvent } from '@mangostudio/shared/environments';
import { en } from '@mangostudio/shared/i18n';
import userEvent from '@testing-library/user-event';
import type { ComponentProps } from 'react';

import { InstallAction as InstallButton } from '../../../../src/features/environments/components/InstallAction';
import { InstallPanel } from '../../../../src/features/environments/components/InstallPanel';
import { InstallScope } from '../../../../src/features/environments/components/InstallScope';
import { render, screen, waitFor, within } from '../../../support/harness/render';
import { jsonResponse } from '../../../support/mocks/json-response';
import { installRecipe } from './fixtures';

const NVM_RECIPE = installRecipe({
  id: 'nvm.install',
  runtimeId: 'nvm',
  action: 'install',
  argv: ['bash', '/tmp/nvm-installer.sh'],
  writes: ['$NVM_DIR'],
  copyCommand: 'curl -fsSL https://example.test/nvm | bash',
});

const NODE_RECIPE = installRecipe({
  id: 'nvm.node.install',
  runtimeId: 'node',
  action: 'use-version',
  inputKind: 'node-version',
  argv: ['bash', '-c', 'nvm install "$1"', 'mangostudio-install', 'lts/*'],
  requires: ['nvm'],
  missingRequirements: ['nvm'],
  writes: ['$NVM_DIR/versions/node'],
  copyCommand: 'nvm install lts/*',
});

const CHAIN_LABEL = 'Install nvm, then Node.js';

/** The button with the scope and the panel every card gives it. */
function InstallAction(props: ComponentProps<typeof InstallButton>) {
  return (
    <InstallScope>
      <InstallButton {...props} />
      <InstallPanel />
    </InstallScope>
  );
}

/**
 * One SSE frame per chunk, as the real server writes them. The exit must land in
 * its own read for the console to be observed across the step change it causes.
 */
function sseResponse(events: readonly InstallStreamEvent[]): Response {
  const encoder = new TextEncoder();
  let index = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      const event = events[index];
      if (!event) {
        controller.close();
        return;
      }
      index += 1;
      controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
    },
  });
  return new Response(body, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

/** `start` is a POST to the install collection itself; every sibling has a suffix. */
function isStartRequest(url: string): boolean {
  return url.replace(/[?#].*$/, '').endsWith('/api/environments/install');
}

function exitEvent(status: 'succeeded' | 'failed'): InstallStreamEvent {
  return {
    type: 'exit',
    code: status === 'succeeded' ? 0 : 1,
    status,
    truncated: false,
    durationMs: 1200,
    done: true,
  };
}

describe('InstallAction', () => {
  const fetchMock = jest.fn();

  /**
   * Requests aimed at the install endpoints. The card also reads unrelated data
   * (tool identities), so "no doomed install" has to be asserted against the
   * endpoint rather than against the whole fetch mock.
   */
  function installRequests(): unknown[][] {
    return fetchMock.mock.calls.filter(([input]) =>
      String(input).includes('/api/environments/install')
    );
  }

  /** The recipe id each `start` call carried, in the order the calls were made. */
  function startedRecipeIds(): string[] {
    return (
      fetchMock.mock.calls
        .filter(([input]) => isStartRequest(String(input)))
        // eslint-disable-next-line @typescript-eslint/no-base-to-string -- The fixture expects the request body to contain serialized JSON.
        .map(([, init]) => JSON.parse(String((init as RequestInit).body)).recipeId as string)
    );
  }

  beforeEach(() => {
    // Reset here and not in an `afterEach`: that one runs while the previous
    // test's card is still mounted, and a request the card makes before
    // `bun.setup.ts` unmounts it would be counted against this test.
    fetchMock.mockReset();
    // `vi.stubGlobal` has no Bun equivalent. `bun.setup.ts` reinstates its
    // unreachable `fetch` after every test, so a plain assignment cannot leak.
    globalThis.fetch = fetchMock as unknown as typeof fetch;
  });

  it('renders the copyable command and issues no request when a guard refuses', async () => {
    const recipe = installRecipe({
      guard: { allowed: false, reasons: ['server-not-loopback'] },
    });

    render(
      <InstallAction
        recipe={recipe}
        catalog={[recipe]}
        input={{ kind: 'none' }}
        label="Install Bun"
      />
    );
    await userEvent.click(screen.getByRole('button', { name: 'Install Bun' }));

    const block = screen.getByTestId('copy-command-block');
    expect(block.textContent).toContain(recipe.copyCommand);
    expect(block.textContent).toContain(
      en.environments.install.guardBlocked['server-not-loopback']
    );
    expect(installRequests()).toHaveLength(0);
  });

  it('says why the hub could not prepare the install', async () => {
    const reason =
      'The installer could not be downloaded: the hub could not resolve or connect to the installer host.';
    fetchMock.mockImplementation((input: unknown) =>
      Promise.resolve(
        String(input).includes('/api/environments/install/prepare')
          ? Response.json({ error: reason, code: 'PROVIDER_ERROR' }, { status: 502 })
          : jsonResponse([])
      )
    );
    const recipe = installRecipe({ guard: { allowed: true, reasons: [] } });
    render(
      <InstallAction
        recipe={recipe}
        catalog={[recipe]}
        input={{ kind: 'none' }}
        label="Install Bun"
      />
    );

    await userEvent.click(screen.getByRole('button', { name: 'Install Bun' }));

    const failed = await screen.findByText(
      en.environments.install.runStatus.install['spawn-failed']
    );
    expect(failed.parentElement).toHaveTextContent(reason);
  });

  it('offers the install again once the guard that refused it flips', async () => {
    const refused = installRecipe({ guard: { allowed: false, reasons: ['disabled'] } });
    const allowed = installRecipe({ guard: { allowed: true, reasons: [] } });
    const view = render(
      <InstallAction
        recipe={refused}
        catalog={[refused]}
        input={{ kind: 'none' }}
        label="Install Bun"
      />
    );
    await userEvent.click(screen.getByRole('button', { name: 'Install Bun' }));
    expect(screen.getByTestId('copy-command-block')).toBeTruthy();

    view.rerender(
      <InstallAction
        recipe={allowed}
        catalog={[allowed]}
        input={{ kind: 'none' }}
        label="Install Bun"
      />
    );

    await waitFor(() => expect(screen.getByRole('button', { name: 'Install Bun' })).toBeTruthy());
    expect(screen.queryByTestId('copy-command-block')).toBeNull();
  });

  it('renders a copy-only recipe as a command with its reason and no run button', () => {
    // codex.uninstall and cursor.uninstall ship exactly like this: no vendor-
    // documented unattended shape, so `argv` never builds and the offer is the
    // copyable command plus why it is the only offer.
    const recipe = installRecipe({
      id: 'cursor.uninstall',
      runtimeId: 'cursor',
      action: 'uninstall',
      runnable: false,
      unrunnableReason: 'vendor-undocumented',
      copyCommand: 'rm -rf ~/.local/share/cursor-agent/versions',
    });

    render(
      <InstallAction
        recipe={recipe}
        catalog={[recipe]}
        input={{ kind: 'none' }}
        label="Uninstall Cursor"
      />
    );

    expect(
      screen.getByText(en.environments.install.unrunnable['vendor-undocumented'])
    ).toBeInTheDocument();
    const block = screen.getByTestId('copy-command-block');
    expect(block.textContent).toContain(recipe.copyCommand);
    // No run affordance at all — copying is the only path this recipe offers.
    expect(screen.queryByRole('button', { name: 'Uninstall Cursor' })).not.toBeInTheDocument();
    expect(installRequests()).toHaveLength(0);
  });

  it('refuses a chain whose step the runtime is too old to run, showing that step', async () => {
    const outdated = {
      ...NVM_RECIPE,
      runnable: false,
      unrunnableReason: 'runtime-outdated',
    } as const;

    render(
      <InstallAction
        recipe={NODE_RECIPE}
        catalog={[outdated, NODE_RECIPE]}
        input={{ kind: 'node-version', version: 'lts' }}
        label="Install LTS"
      />
    );
    await userEvent.click(screen.getByRole('button', { name: CHAIN_LABEL }));

    const block = screen.getByTestId('copy-command-block');
    expect(block.textContent).toContain(en.environments.install.unrunnable['runtime-outdated']);
    expect(block.textContent).toContain(NVM_RECIPE.copyCommand);
    expect(installRequests()).toHaveLength(0);
  });

  it('states the requirement instead of offering a button nothing here can satisfy', () => {
    // The catalog has no nvm recipe, so no chain reaches Node on this machine.
    render(
      <InstallAction
        recipe={NODE_RECIPE}
        catalog={[NODE_RECIPE]}
        input={{ kind: 'node-version', version: 'lts' }}
        label="Install LTS"
      />
    );

    expect(screen.getByTestId('install-unresolved').textContent).toContain(
      'MangoStudio cannot install nvm on this machine'
    );
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
    expect(installRequests()).toHaveLength(0);
  });

  it('offers the prerequisite chain and runs its steps in order', async () => {
    let prepared = 0;
    fetchMock.mockImplementation((input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes('/install/prepare')) {
        prepared += 1;
        const recipe = prepared === 1 ? NVM_RECIPE : NODE_RECIPE;
        return Promise.resolve(
          jsonResponse({ preparationId: `prep-${prepared}`, expiresAt: null, recipe })
        );
      }
      if (isStartRequest(url)) {
        // eslint-disable-next-line @typescript-eslint/no-base-to-string -- The fixture expects the request body to contain serialized JSON.
        const { recipeId } = JSON.parse(String(init?.body)) as { recipeId: string };
        return Promise.resolve(jsonResponse({ runId: `run-${recipeId}`, attached: false }));
      }
      if (url.includes('/log')) {
        const line = url.includes('nvm.install') ? 'installing nvm' : 'installing node';
        return Promise.resolve(
          sseResponse([
            { type: 'log', stream: 'stdout', line, done: false },
            exitEvent('succeeded'),
          ])
        );
      }
      return Promise.resolve(jsonResponse({}));
    });

    render(
      <InstallAction
        recipe={NODE_RECIPE}
        catalog={[NVM_RECIPE, NODE_RECIPE]}
        input={{ kind: 'node-version', version: 'lts' }}
        label="Install LTS"
      />
    );

    // One affordance for the whole chain, not a bare install that would 409.
    await userEvent.click(screen.getByRole('button', { name: CHAIN_LABEL }));

    // One dialog, both commands, in the order they will run.
    const steps = await screen.findAllByTestId('install-step');
    expect(steps).toHaveLength(2);
    expect(steps[0]?.textContent).toContain('Step 1 of 2 · nvm');
    expect(steps[1]?.textContent).toContain('Step 2 of 2 · Node.js');

    await userEvent.click(screen.getByRole('button', { name: en.environments.install.run }));

    await waitFor(() => expect(startedRecipeIds()).toEqual(['nvm.install', 'nvm.node.install']));
    await waitFor(() =>
      expect(screen.getByTestId('install-console').textContent).toContain('installing node')
    );
    expect(screen.getByTestId('install-step-label').textContent).toBe('Step 2 of 2 · Node.js');
  });

  it('does not show the confirmation dialog again while a later chain step starts', async () => {
    let releaseSecondStart: () => void = () => undefined;
    const secondStartGate = new Promise<void>((resolve) => {
      releaseSecondStart = resolve;
    });
    let prepared = 0;
    let started = 0;
    fetchMock.mockImplementation((input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes('/install/prepare')) {
        prepared += 1;
        const recipe = prepared === 1 ? NVM_RECIPE : NODE_RECIPE;
        return Promise.resolve(
          jsonResponse({ preparationId: `prep-${prepared}`, expiresAt: null, recipe })
        );
      }
      if (isStartRequest(url)) {
        started += 1;
        // eslint-disable-next-line @typescript-eslint/no-base-to-string -- The fixture expects the request body to contain serialized JSON.
        const { recipeId } = JSON.parse(String(init?.body)) as { recipeId: string };
        if (started === 2) {
          return secondStartGate.then(() =>
            jsonResponse({ runId: `run-${recipeId}`, attached: false })
          );
        }
        return Promise.resolve(jsonResponse({ runId: `run-${recipeId}`, attached: false }));
      }
      if (url.includes('/log')) {
        const line = url.includes('nvm.install') ? 'installing nvm' : 'installing node';
        return Promise.resolve(
          sseResponse([
            { type: 'log', stream: 'stdout', line, done: false },
            exitEvent('succeeded'),
          ])
        );
      }
      return Promise.resolve(jsonResponse({}));
    });

    render(
      <InstallAction
        recipe={NODE_RECIPE}
        catalog={[NVM_RECIPE, NODE_RECIPE]}
        input={{ kind: 'node-version', version: 'lts' }}
        label="Install LTS"
      />
    );
    await userEvent.click(screen.getByRole('button', { name: CHAIN_LABEL }));
    await screen.findAllByTestId('install-step');
    await userEvent.click(screen.getByRole('button', { name: en.environments.install.run }));

    // The second start is held open so this assertion sits in `starting` for
    // step 2. A second dialog here would let Cancel dismiss a run already
    // in flight.
    await waitFor(() => expect(started).toBe(2));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    releaseSecondStart();
    await waitFor(() => expect(startedRecipeIds()).toEqual(['nvm.install', 'nvm.node.install']));
  });

  it('stops the chain and says so when a prerequisite does not finish', async () => {
    fetchMock.mockImplementation((input: string | URL | Request) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes('/install/prepare')) {
        return Promise.resolve(
          jsonResponse({ preparationId: 'prep-1', expiresAt: null, recipe: NVM_RECIPE })
        );
      }
      if (isStartRequest(url)) {
        return Promise.resolve(jsonResponse({ runId: 'run-nvm', attached: false }));
      }
      if (url.includes('/log')) {
        return Promise.resolve(
          sseResponse([
            { type: 'log', stream: 'stderr', line: 'download failed', done: false },
            exitEvent('failed'),
          ])
        );
      }
      return Promise.resolve(jsonResponse({}));
    });

    render(
      <InstallAction
        recipe={NODE_RECIPE}
        catalog={[NVM_RECIPE, NODE_RECIPE]}
        input={{ kind: 'node-version', version: 'lts' }}
        label="Install LTS"
      />
    );
    await userEvent.click(screen.getByRole('button', { name: CHAIN_LABEL }));
    await screen.findAllByTestId('install-step');
    await userEvent.click(screen.getByRole('button', { name: en.environments.install.run }));

    // Node on top of an nvm that never arrived would fail with a worse message
    // than the one already on screen, so the second step is never attempted.
    await waitFor(() =>
      expect(screen.getByTestId('install-chain-stopped').textContent).toContain(
        'Node.js was not installed'
      )
    );
    expect(startedRecipeIds()).toEqual(['nvm.install']);
  });

  it('renders nothing when the server never offered the recipe', () => {
    render(
      <InstallAction recipe={undefined} catalog={[]} input={{ kind: 'none' }} label="Install Bun" />
    );

    expect(screen.queryByRole('button', { name: 'Install Bun' })).not.toBeInTheDocument();
  });

  it('quotes an argument containing whitespace in the confirmation', async () => {
    const recipe = installRecipe({ argv: ['bash', '/tmp/mango installer.sh'] });
    fetchMock.mockImplementation(() =>
      Promise.resolve(jsonResponse({ preparationId: 'prep-1', expiresAt: null, recipe }))
    );

    render(
      <InstallAction
        recipe={recipe}
        catalog={[recipe]}
        input={{ kind: 'none' }}
        label="Install Bun"
      />
    );
    await userEvent.click(screen.getByRole('button', { name: 'Install Bun' }));

    // The dialog exists to show what will run; a path with a space in it must
    // not be displayed as two arguments.
    expect((await screen.findByTestId('install-argv')).textContent).toBe(
      "bash '/tmp/mango installer.sh'"
    );
  });

  it('keeps the console and its output after the run exits', async () => {
    const recipe = installRecipe();
    fetchMock.mockImplementation((input: string | URL | Request) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes('/install/prepare')) {
        return Promise.resolve(jsonResponse({ preparationId: 'prep-1', expiresAt: null, recipe }));
      }
      if (url.includes('/log')) {
        return Promise.resolve(
          sseResponse([
            { type: 'log', stream: 'stdout', line: 'unpacking', done: false },
            exitEvent('succeeded'),
          ])
        );
      }
      return Promise.resolve(jsonResponse({ runId: 'run-1', attached: true }));
    });

    render(
      <InstallAction
        recipe={recipe}
        catalog={[recipe]}
        input={{ kind: 'none' }}
        label="Install Bun"
      />
    );
    await userEvent.click(screen.getByRole('button', { name: 'Install Bun' }));

    await screen.findByTestId('install-argv');
    await userEvent.click(screen.getByRole('button', { name: en.environments.install.run }));

    // The exit moves the flow to `finished`; the console it produced must not be
    // torn down along with the run that filled it.
    await waitFor(() =>
      expect(screen.getByTestId('install-console').textContent).toContain('unpacking')
    );
    expect(screen.getByTestId('install-console').textContent).toContain(
      en.environments.install.runStatus.install.succeeded
    );
    expect(screen.getByTestId('install-exit-summary')).toBeInTheDocument();
    // A lone install is not a chain, so nothing labels it as a step.
    expect(screen.queryByTestId('install-step-label')).not.toBeInTheDocument();
  });

  it.each([
    ['uninstall', 'Remove', 'Removing…', 'Cancel removal', 'Removal finished'],
    ['update', 'Run update', 'Updating…', 'Cancel update', 'Update finished'],
    [
      'set-default',
      'Change version',
      'Setting the version…',
      'Cancel version change',
      'Version set',
    ],
  ] as const)(
    'never calls a run that does %s an install',
    async (action, run, running, cancel, done) => {
      const recipe = installRecipe({ action });
      let finish: () => void = () => undefined;
      fetchMock.mockImplementation((input: string | URL | Request) => {
        const url = String(input instanceof Request ? input.url : input);
        if (url.includes('/install/prepare')) {
          return Promise.resolve(
            jsonResponse({ preparationId: 'prep-1', expiresAt: null, recipe })
          );
        }
        if (url.includes('/log')) {
          const body = new ReadableStream<Uint8Array>({
            start(controller) {
              finish = () => {
                const frame = `data: ${JSON.stringify(exitEvent('succeeded'))}\n\n`;
                controller.enqueue(new TextEncoder().encode(frame));
                controller.close();
              };
            },
          });
          return Promise.resolve(
            new Response(body, { headers: { 'Content-Type': 'text/event-stream' } })
          );
        }
        return Promise.resolve(jsonResponse({ runId: 'run-1', attached: true }));
      });
      render(
        <InstallAction recipe={recipe} catalog={[recipe]} input={{ kind: 'none' }} label="Go" />
      );

      await userEvent.click(screen.getByRole('button', { name: 'Go' }));
      await screen.findByTestId('install-argv');
      await userEvent.click(screen.getByRole('button', { name: run }));

      const console = await screen.findByTestId('install-console');
      expect(within(console).getByText(running)).toBeInTheDocument();
      expect(within(console).getByRole('button', { name: cancel })).toBeInTheDocument();

      finish();
      expect(await within(console).findByText(done)).toBeInTheDocument();
      expect(console.textContent?.toLowerCase()).not.toContain('install');
    }
  );
});
