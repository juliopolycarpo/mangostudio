/**
 * A running install chain against the screen it changes.
 *
 * Every step makes something true that the card was waiting for, so the button
 * that started the chain is usually gone before the chain ends. The run, its
 * console and its outcome have to outlive that button, and Close has to end it.
 */

import { afterEach, describe, expect, it } from 'bun:test';

import type { InstallRecipePreview } from '@mangostudio/shared/environments';
import { en } from '@mangostudio/shared/i18n';
import { useQuery } from '@tanstack/react-query';
import { act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactElement } from 'react';

import { AgentCliCard } from '../../../../src/features/environments/components/AgentCliCard';
import { NodeVersionTable } from '../../../../src/features/environments/components/NodeVersionTable';
import { RuntimeCard } from '../../../../src/features/environments/components/RuntimeCard';
import { SetupChecklist } from '../../../../src/features/environments/components/SetupChecklist';
import { environmentKeys } from '../../../../src/features/environments/queries';
import { ToolchainStep } from '../../../../src/features/onboarding/steps/ToolchainStep';
import { flushAsyncRender, render, screen, waitFor } from '../../../support/harness/render';
import { FakeInstallServer } from '../../../support/mocks/fake-install-server';
import {
  agentCliStatus,
  installation,
  installRecipe,
  runtimeStatus,
  versionManagerStatus,
} from './fixtures';

const NVM_RECIPE = installRecipe({ id: 'nvm.install', runtimeId: 'nvm' });

const NODE_RECIPE = installRecipe({
  id: 'nvm.node.install',
  runtimeId: 'node',
  action: 'use-version',
  inputKind: 'node-version',
  requires: ['nvm'],
  missingRequirements: ['nvm'],
});

const CLAUDE_RECIPE = installRecipe({
  id: 'claude.install',
  runtimeId: 'claude',
  requires: ['node'],
});

const RECIPES = [NVM_RECIPE, NODE_RECIPE];
const NODE_CHAIN_LABEL = 'Install nvm, then Node.js';

const INSTALLED_NODE = runtimeStatus({
  id: 'node',
  installations: [installation({ path: '/usr/bin/node', version: '24.0.0', effective: true })],
  effective: installation({ path: '/usr/bin/node', version: '24.0.0', effective: true }),
});

function nodeTable(installed: boolean): ReactElement {
  return <NodeVersionTable status={versionManagerStatus({ installed })} recipes={RECIPES} />;
}

function setupChecklist(installed: boolean): ReactElement {
  return (
    <SetupChecklist
      runtimes={[installed ? INSTALLED_NODE : runtimeStatus({ id: 'node' })]}
      agents={[
        agentCliStatus({
          effective: installation({ path: '/usr/bin/claude', version: '2.1.0' }),
        }),
      ]}
      recipes={RECIPES}
      machine={undefined}
      hasModel={false}
    />
  );
}

function nodeCard(installed: boolean): ReactElement {
  return (
    <RuntimeCard
      status={installed ? INSTALLED_NODE : runtimeStatus({ id: 'node' })}
      recipes={RECIPES}
    />
  );
}

function agentCard(installed: boolean): ReactElement {
  const effective = installation({ path: '/usr/bin/claude', version: '2.1.0', effective: true });
  return (
    <AgentCliCard
      status={agentCliStatus(installed ? { installations: [effective], effective } : {})}
      recipes={[CLAUDE_RECIPE]}
    />
  );
}

describe('a running install chain', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  function installServer(recipes: readonly InstallRecipePreview[] = RECIPES): FakeInstallServer {
    const server = new FakeInstallServer(recipes);
    globalThis.fetch = server.fetch;
    return server;
  }

  /** Presses the install button and Run, and waits for the first step's log. */
  async function runFirstStep(
    server: FakeInstallServer,
    buttonName: string,
    recipeId: string
  ): Promise<void> {
    await userEvent.click(screen.getByRole('button', { name: buttonName }));
    await screen.findAllByTestId('install-step');
    await userEvent.click(screen.getByRole('button', { name: en.environments.install.run }));
    await waitFor(() => expect(server.hasOpenLog(recipeId)).toBe(true));
  }

  async function finishStep(server: FakeInstallServer, recipeId: string): Promise<void> {
    await act(async () => {
      server.finish(recipeId);
      await Promise.resolve();
    });
    await flushAsyncRender();
  }

  it.each([
    ['the version table', nodeTable, NODE_CHAIN_LABEL],
    ['the setup checklist', setupChecklist, NODE_CHAIN_LABEL],
    ['the Node card', nodeCard, NODE_CHAIN_LABEL],
  ])('keeps its console in %s when the first step removes the button', async (_, view, label) => {
    const server = installServer();
    const { rerender } = render(view(false));
    await runFirstStep(server, label, 'nvm.install');

    // Any refetch does this, a window focus included, not only the flow's own.
    rerender(view(true));
    expect(screen.getByTestId('install-console')).toBeInTheDocument();

    await finishStep(server, 'nvm.install');
    await waitFor(() => expect(server.hasOpenLog('nvm.node.install')).toBe(true));
    await finishStep(server, 'nvm.node.install');

    expect(screen.getByTestId('install-console').textContent).toContain(
      'output of nvm.node.install'
    );
    expect(server.started).toEqual(['nvm.install', 'nvm.node.install']);
  });

  it('keeps the outcome of an agent install that replaces the install button', async () => {
    const server = installServer([CLAUDE_RECIPE]);
    const { rerender } = render(agentCard(false));
    await runFirstStep(server, 'Install Claude Code', CLAUDE_RECIPE.id);

    rerender(agentCard(true));
    expect(screen.getByTestId('install-console')).toBeInTheDocument();
    await finishStep(server, CLAUDE_RECIPE.id);

    expect(screen.getByTestId('install-console').textContent).toContain(
      en.environments.install.runStatus.install.succeeded
    );
  });

  it('keeps the outcome in the onboarding row its own refresh turns ready', async () => {
    const server = installServer();
    server.answer('/api/environments/runtimes', [runtimeStatus({ id: 'node', health: 'missing' })]);
    server.answer('/api/environments/install/recipes', RECIPES);
    render(<ToolchainStep environmentId="local" />);
    await screen.findByRole('button', { name: NODE_CHAIN_LABEL });
    await runFirstStep(server, NODE_CHAIN_LABEL, 'nvm.install');

    server.answer('/api/environments/runtimes', [INSTALLED_NODE]);
    await finishStep(server, 'nvm.install');
    await waitFor(() => expect(server.hasOpenLog('nvm.node.install')).toBe(true));
    expect(screen.getByTestId('install-console')).toBeInTheDocument();
    await finishStep(server, 'nvm.node.install');

    const row = screen.getByTestId('onboarding-runtime-node');
    await waitFor(() => expect(row).toHaveAttribute('data-ready', 'true'));
    expect(row).toContainElement(screen.getByTestId('install-console'));
  });

  /** Stands for any environments query on screen, and counts its reads. */
  function EnvironmentsReader({ read }: { readonly read: () => Promise<number> }) {
    useQuery({ queryKey: [...environmentKeys.all, 'reader'], queryFn: read });
    return null;
  }

  it('refreshes the environments once, when the last step has ended', async () => {
    const server = installServer();
    let reads = 0;
    render(
      <>
        <EnvironmentsReader read={() => Promise.resolve((reads += 1))} />
        {nodeTable(false)}
      </>
    );
    await runFirstStep(server, NODE_CHAIN_LABEL, 'nvm.install');
    expect(reads).toBe(1);

    await finishStep(server, 'nvm.install');
    await waitFor(() => expect(server.hasOpenLog('nvm.node.install')).toBe(true));
    expect(reads).toBe(1);

    await finishStep(server, 'nvm.node.install');
    await waitFor(() => expect(reads).toBe(2));
  });

  it('starts nothing more once the console is closed between two steps', async () => {
    const server = installServer();
    const releasePrepare = server.hold('prepare', 'nvm.node.install');
    const refresh = Promise.withResolvers<number>();
    let reads = 0;
    render(
      <>
        <EnvironmentsReader
          read={() => {
            reads += 1;
            return reads === 1 ? Promise.resolve(reads) : refresh.promise;
          }}
        />
        {nodeTable(false)}
      </>
    );
    await runFirstStep(server, NODE_CHAIN_LABEL, 'nvm.install');
    await finishStep(server, 'nvm.install');

    await userEvent.click(screen.getByRole('button', { name: en.environments.install.close }));
    await act(async () => {
      refresh.resolve(reads);
      releasePrepare();
      await Promise.resolve();
    });
    await flushAsyncRender();

    expect(server.started).toEqual(['nvm.install']);
    expect(screen.queryByTestId('install-console')).not.toBeInTheDocument();
    // The step that did run changed the machine, so Close still refreshes.
    expect(reads).toBe(2);
  });

  it('cancels a step whose start was already on its way when the console closed', async () => {
    const server = installServer();
    const releaseStart = server.hold('start', 'nvm.node.install');
    render(nodeTable(false));
    await runFirstStep(server, NODE_CHAIN_LABEL, 'nvm.install');
    await finishStep(server, 'nvm.install');
    await waitFor(() => expect(server.started).toContain('nvm.node.install'));

    await userEvent.click(screen.getByRole('button', { name: en.environments.install.close }));
    releaseStart();

    await waitFor(() =>
      expect(server.cancelledRunIds).toEqual([FakeInstallServer.runIdFor('nvm.node.install')])
    );
    expect(screen.queryByTestId('install-console')).not.toBeInTheDocument();
  });

  it('starts nothing more once its card has left the screen', async () => {
    const server = installServer();
    const releasePrepare = server.hold('prepare', 'nvm.node.install');
    const { unmount } = render(nodeTable(false));
    await runFirstStep(server, NODE_CHAIN_LABEL, 'nvm.install');
    await finishStep(server, 'nvm.install');
    await waitFor(() => expect(server.prepared).toContain('nvm.node.install'));

    unmount();
    releasePrepare();
    await flushAsyncRender();

    expect(server.started).toEqual(['nvm.install']);
  });
});
