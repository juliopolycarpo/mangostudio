/**
 * buildSetupRows: the pure rule behind the Overview's Setup checklist — a
 * status per row, and the remedy structurally shaped for whatever fixes it.
 */

import { describe, expect, it } from 'bun:test';

import type {
  AgentCliStatus,
  InstallRecipePreview,
  RuntimeStatus,
} from '@mangostudio/shared/environments';
import { en } from '@mangostudio/shared/i18n';
import type { MachineStatus } from '@mangostudio/shared/machine';

import { buildSetupRows } from '../../../../src/features/environments/setup-checklist';
import {
  agentCliStatus,
  installation,
  installRecipe,
  machineStatus,
  mangostudioStatus,
  runtimeStatus,
} from './fixtures';

const GIT_WIN_RECIPE = installRecipe({
  id: 'git.install.windows',
  runtimeId: 'git',
  action: 'install',
  platforms: ['win32'],
});
const NVM_NODE_INSTALL = installRecipe({
  id: 'nvm.node.install',
  runtimeId: 'node',
  action: 'use-version',
  inputKind: 'node-version',
});
const NVM_NODE_SET_DEFAULT = installRecipe({
  id: 'nvm.node.set-default',
  runtimeId: 'node',
  action: 'set-default',
  inputKind: 'node-version',
});

function rowFor(
  id: string,
  runtimes: RuntimeStatus[] = [],
  agents: AgentCliStatus[] = [],
  recipes: InstallRecipePreview[] = [],
  machine: MachineStatus | undefined = undefined,
  hasModel: boolean | undefined = false
) {
  const row = buildSetupRows(en, runtimes, agents, recipes, machine, hasModel).find(
    (entry) => entry.id === id
  );
  if (!row) throw new Error(`expected a "${id}" row`);
  return row;
}

describe('buildSetupRows — git', () => {
  it('is done, with no remedy, once git has an effective installation', () => {
    const runtimes = [
      runtimeStatus({
        id: 'git',
        installations: [installation({ path: '/usr/bin/git', version: '2.47.0', effective: true })],
      }),
    ];

    const row = rowFor('git', runtimes);

    expect(row.status).toBe('done');
    expect(row.remedy).toEqual({ kind: 'none' });
  });

  it('offers the install recipe on Windows', () => {
    const row = rowFor('git', [], [], [GIT_WIN_RECIPE], machineStatus({ platform: 'win32' }));

    expect(row.status).toBe('todo');
    if (row.remedy.kind !== 'install') throw new Error(`expected install, got ${row.remedy.kind}`);
    expect(row.remedy.step.recipe.id).toBe('git.install.windows');
  });

  it('offers a copyable xcode-select command on macOS', () => {
    const row = rowFor('git', [], [], [], machineStatus({ platform: 'darwin' }));

    expect(row.remedy).toEqual({
      kind: 'copy',
      label: en.environments.overview.setup.gitDarwinRemedy,
      value: 'xcode-select --install',
    });
  });

  it('falls back to the distro package-manager hint on Linux', () => {
    const row = rowFor('git', [], [], [], machineStatus({ platform: 'linux' }));

    expect(row.remedy).toEqual({
      kind: 'text',
      text: en.environments.overview.setup.gitLinuxRemedy,
    });
  });
});

describe('buildSetupRows — node', () => {
  it('is todo with the install chain when nothing is installed yet', () => {
    const row = rowFor('node', [], [], [NVM_NODE_INSTALL, NVM_NODE_SET_DEFAULT]);

    expect(row.status).toBe('todo');
    if (row.remedy.kind !== 'install') throw new Error(`expected install, got ${row.remedy.kind}`);
    expect(row.remedy.step.recipe.id).toBe('nvm.node.install');
    // nvm install keeps an existing default alias, so the chain must set it.
    expect(row.remedy.followUp?.map((step) => step.recipe.id)).toEqual(['nvm.node.set-default']);
  });

  it('is done when the effective Node carries no outdated-lts finding', () => {
    const runtimes = [
      runtimeStatus({
        id: 'node',
        installations: [
          installation({ path: '/usr/bin/node', version: '22.13.0', effective: true }),
        ],
      }),
    ];

    expect(rowFor('node', runtimes).status).toBe('done');
  });

  /** What the runtime answers after nvm installed Node: off the hub's PATH, first for processes. */
  function nodeInstalledByNvmOffPath(findings: RuntimeStatus['findings'] = []): RuntimeStatus {
    const path = '/home/dev/.nvm/versions/node/v24.1.0/bin/node';
    return runtimeStatus({
      id: 'node',
      installations: [installation({ path, version: '24.1.0', pathSource: 'nvm' })],
      autoSelection: {
        reason: 'manager-default',
        dir: '/home/dev/.nvm/versions/node/v24.1.0/bin',
        installationPath: path,
      },
      findings,
    });
  }

  it('is done for a Node that processes run although the hub has it on no PATH', () => {
    const row = rowFor('node', [nodeInstalledByNvmOffPath()], [], [NVM_NODE_INSTALL]);

    expect(
      row.status,
      `(setup checklist node row, manager default off PATH): expected status: done | received: ${row.status}`
    ).toBe('done');
    expect(row.remedy).toEqual({ kind: 'none' });
  });

  it('is todo, with the update chain, when that Node is too old', () => {
    const tooOld = nodeInstalledByNvmOffPath([
      {
        code: 'version-below-minimum',
        params: {
          path: '/home/dev/.nvm/versions/node/v24.1.0/bin/node',
          version: '24.1.0',
          minimumVersion: '26.0',
        },
        // The runtime marks it so for every Node that is not on PATH.
        severity: 'info',
      },
    ]);

    const row = rowFor('node', [tooOld], [], [NVM_NODE_INSTALL, NVM_NODE_SET_DEFAULT]);

    expect(row.status).toBe('todo');
    expect(row.remedy.kind).toBe('install');
  });

  it('is todo, with the update chain, when the effective Node is flagged outdated', () => {
    const runtimes = [
      runtimeStatus({
        id: 'node',
        installations: [
          installation({
            path: '/home/dev/.nvm/versions/node/v18/bin/node',
            version: '18.20.0',
            effective: true,
            pathSource: 'nvm',
          }),
        ],
        findings: [
          { code: 'outdated-lts', params: { version: '18.20.0', ltsStatus: 'end-of-life' } },
        ],
      }),
    ];

    const row = rowFor('node', runtimes, [], [NVM_NODE_INSTALL, NVM_NODE_SET_DEFAULT]);

    expect(row.status).toBe('todo');
    if (row.remedy.kind !== 'install') throw new Error(`expected install, got ${row.remedy.kind}`);
    expect(row.remedy.followUp?.map((step) => step.recipe.id)).toEqual(['nvm.node.set-default']);
  });

  it('does not fail an effective Node over an outdated finding that belongs to a different installation', () => {
    // The severity-'info' case: a stale, non-effective Node also emits
    // `outdated-lts`, but must never drag a healthy effective one to `todo`.
    const runtimes = [
      runtimeStatus({
        id: 'node',
        installations: [
          installation({ path: '/usr/bin/node', version: '22.13.0', effective: true }),
        ],
        findings: [
          {
            code: 'outdated-lts',
            params: { version: '18.20.0', ltsStatus: 'end-of-life' },
            severity: 'info',
          },
        ],
      }),
    ];

    expect(rowFor('node', runtimes).status).toBe('done');
  });
});

describe('buildSetupRows — bun', () => {
  it('is optional either way, done when installed', () => {
    const installed = [
      runtimeStatus({
        id: 'bun',
        installations: [
          installation({ path: '/home/dev/.bun/bin/bun', version: '1.3.14', effective: true }),
        ],
      }),
    ];

    expect(rowFor('bun', installed).status).toBe('done');
    expect(rowFor('bun', []).status).toBe('optional');
  });
});

describe('buildSetupRows — agent', () => {
  it('is done when an agent is effective and authenticated, and todo when it is seen to be signed out', () => {
    const signedIn = [
      agentCliStatus({
        effective: installation({ path: '/usr/local/bin/claude', version: '2.1.220' }),
        authenticated: true,
        authSignal: 'file-present',
      }),
    ];
    const installedNotSignedIn = [
      agentCliStatus({
        effective: installation({ path: '/usr/local/bin/claude', version: '2.1.220' }),
        authenticated: false,
        authSignal: 'file-absent',
      }),
    ];

    expect(rowFor('agent', [], signedIn).status).toBe('done');
    expect(rowFor('agent', [], installedNotSignedIn).status).toBe('todo');

    const row = rowFor('agent', [], installedNotSignedIn);
    expect(row.remedy).toEqual({
      kind: 'link',
      to: '/environments/agents',
      label: expect.any(String),
    });
  });

  it('counts an installed agent whose sign-in is unknown as ready, and keeps signed-out as todo', () => {
    const effective = installation({ path: '/usr/local/bin/claude', version: '2.1.220' });
    const unknownSignIn = [
      agentCliStatus({ effective, authenticated: false, authSignal: 'unknown' }),
    ];
    const signedOut = [
      agentCliStatus({ effective, authenticated: false, authSignal: 'file-absent' }),
    ];
    const notInstalled = [agentCliStatus({ authenticated: false, authSignal: 'unknown' })];

    const unknownRow = rowFor('agent', [], unknownSignIn);
    expect(
      unknownRow.status,
      `(setup checklist agent row, authSignal unknown): expected status: done | received: ${unknownRow.status}`
    ).toBe('done');
    expect(unknownRow.remedy).toEqual({ kind: 'none' });

    const signedOutRow = rowFor('agent', [], signedOut);
    expect(
      signedOutRow.status,
      `(setup checklist agent row, authSignal file-absent): expected status: todo | received: ${signedOutRow.status}`
    ).toBe('todo');

    const missingRow = rowFor('agent', [], notInstalled);
    expect(
      missingRow.status,
      `(setup checklist agent row, no effective install): expected status: todo | received: ${missingRow.status}`
    ).toBe('todo');
  });
});

describe('buildSetupRows — agent, answered by a model', () => {
  const agentStatus = (agents: AgentCliStatus[] | undefined, hasModel: boolean | undefined) =>
    buildSetupRows(en, [], agents, [], undefined, hasModel).find((row) => row.id === 'agent')
      ?.status;

  it('does not count MangoStudio itself as an agent CLI', () => {
    const row = rowFor('agent', [], [mangostudioStatus()]);

    expect(
      row.status,
      `(setup checklist agent row, only MangoStudio listed, no model): expected status: todo | received: ${row.status}`
    ).toBe('todo');
  });

  it('is done with a model and no agent CLI, because a key is enough to chat', () => {
    expect(agentStatus([mangostudioStatus()], true)).toBe('done');
  });

  it('is done as soon as one source says so, and unknown until both say no', () => {
    const signedIn = agentCliStatus({
      effective: installation({ path: '/usr/local/bin/claude', version: '2.1.220' }),
      authenticated: true,
    });
    expect(agentStatus(undefined, true)).toBe('done');
    expect(agentStatus([signedIn], undefined)).toBe('done');
    expect(agentStatus(undefined, false)).toBe('unknown');
    expect(agentStatus([mangostudioStatus()], undefined)).toBe('unknown');
  });
});

describe('buildSetupRows — hub-service', () => {
  it('is done when the service is installed and running', () => {
    const machine = machineStatus({
      service: {
        schemaVersion: 1,
        platform: 'linux',
        unitName: 'mangostudio.service',
        installed: true,
        enabled: true,
        running: true,
      },
    });

    expect(rowFor('hub-service', [], [], [], machine).status).toBe('done');
  });

  it('is todo with a link to This machine when it is not', () => {
    const row = rowFor('hub-service', [], [], [], machineStatus());

    expect(row.status).toBe('todo');
    expect(row.remedy).toEqual({
      kind: 'link',
      to: '/environments/machine',
      label: expect.any(String),
    });
  });

  it('is unknown, with nothing to do, until the machine query answers', () => {
    expect(rowFor('hub-service')).toMatchObject({ status: 'unknown', remedy: { kind: 'none' } });
  });
});

describe('buildSetupRows — a check without an answer', () => {
  for (const id of ['git', 'node', 'bun', 'agent', 'hub-service'] as const) {
    // "To do" here would offer to install a tool the machine may already have.
    it(`reports ${id} as unknown and offers no remedy`, () => {
      const row = buildSetupRows(
        en,
        undefined,
        undefined,
        [NVM_NODE_INSTALL],
        undefined,
        undefined
      ).find((candidate) => candidate.id === id);
      expect(row).toMatchObject({ status: 'unknown', remedy: { kind: 'none' } });
    });
  }
});
