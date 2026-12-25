import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { RuntimeCapabilityManifest } from '@mangostudio/shared/runtime-contract';

import { splitNameWithOwner } from '../../../../src/modules/github/application/github-repo-resolver';
import { readPullRequestTemplate } from '../../../../src/modules/github/infrastructure/pull-request-inputs';
import type { RuntimeClient } from '../../../../src/services/runtime-client/runtime-client';
import {
  RuntimeConnectionManager,
  setRuntimeConnectionManagerForTests,
} from '../../../../src/services/runtime-client/runtime-connection-manager';
import { initFixtureRepository, runFixtureGit } from '../../../support/git-repository';
import { removeFixtureDir } from '../../../support/remove-fixture-dir';

const SOURCE = {
  workdir: '/remote/repo',
  selection: { userId: 'user-1', environmentId: 'devbox' },
};

const POSIX_MANIFEST: RuntimeCapabilityManifest = {
  platform: 'linux',
  arch: 'x64',
  pathStyle: 'posix',
  homeDir: '/remote/home',
  shells: ['bash'],
  git: { available: true, version: '2.51.0' },
  gh: { available: true, version: '2.97.0' },
  features: {
    tools: true,
    git: true,
    probing: false,
    mcp: false,
    library: false,
    checkpoints: true,
  },
};

type AnswerGit = (args: string[], cwd: string) => Promise<string>;

/** A runtime whose `git` answers from this test rather than a machine. */
class FakePullRequestRuntime {
  constructor(private readonly answerGit: AnswerGit) {}

  install(): void {
    setRuntimeConnectionManagerForTests(
      new RuntimeConnectionManager({
        resolveEnvironment: (userId, environmentId) =>
          Promise.resolve({
            id: environmentId,
            userId,
            name: 'Remote',
            transportKind: 'stdio',
            config: {},
            enabled: true,
          }),
        connectors: {
          stdio: () => Promise.resolve({ client: this.client(), close: () => undefined }),
        },
      })
    );
  }

  private client(): RuntimeClient {
    return {
      manifest: POSIX_MANIFEST,
      git: {
        exec: async ({ args, cwd }: { args: string[]; cwd: string }) => {
          return { stdout: await this.answerGit(args, cwd), stderr: '', exitCode: 0 };
        },
      },
    } as unknown as RuntimeClient;
  }
}

afterEach(() => {
  setRuntimeConnectionManagerForTests(undefined);
});

describe('pull request template', () => {
  let repository: string;

  beforeEach(async () => {
    repository = await mkdtemp(join(tmpdir(), 'mango-pr-template-'));
    new FakePullRequestRuntime((args, cwd) => runFixtureGit(cwd, args)).install();
  });

  afterEach(() => removeFixtureDir({ role: 'pr-template-repository', path: repository }));

  /** The template of a repository with `files`, for a chat open in `folder`. */
  async function templateOf(files: Record<string, string>, folder = ''): Promise<string> {
    await initFixtureRepository(repository, { files });
    return readPullRequestTemplate({ ...SOURCE, workdir: join(repository, folder) });
  }

  it.each([
    '.github/pull_request_template.md',
    '.github/PULL_REQUEST_TEMPLATE.md',
    '.github/pull_request_template.txt',
    'Pull_Request_Template.md',
    'docs/PULL_REQUEST_TEMPLATE.md',
  ])('reads %s', async (path) => {
    expect(await templateOf({ [path]: '## Summary' })).toBe('## Summary');
  });

  it('finds the template of the repository for a chat open in a subfolder', async () => {
    const files = { '.github/PULL_REQUEST_TEMPLATE.md': '## Summary', 'apps/api/index.ts': '' };

    expect(await templateOf(files, 'apps/api')).toBe('## Summary');
  });

  it('prefers .github, then the root, then docs', async () => {
    const files = {
      'docs/pull_request_template.md': 'docs',
      'pull_request_template.md': 'root',
      '.github/PULL_REQUEST_TEMPLATE.md': '.github',
    };

    expect(await templateOf(files)).toBe('.github');
    await runFixtureGit(repository, ['rm', '-q', '.github/PULL_REQUEST_TEMPLATE.md']);
    expect(await readPullRequestTemplate({ ...SOURCE, workdir: repository })).toBe('root');
  });

  it('treats a repository with no template as an empty body', async () => {
    // A folder of several templates has no default; GitHub picks one by query parameter.
    const files = { '.github/PULL_REQUEST_TEMPLATE/release.md': 'one of several' };

    expect(await templateOf(files)).toBe('');
  });

  it('treats an unreachable runtime as an empty body', async () => {
    setRuntimeConnectionManagerForTests(
      new RuntimeConnectionManager({
        resolveEnvironment: () => Promise.reject(new Error('environment is gone')),
        connectors: { stdio: () => Promise.reject(new Error('unreachable')) },
      })
    );

    await expect(readPullRequestTemplate(SOURCE)).resolves.toBe('');
  });
});

describe('splitNameWithOwner', () => {
  it('splits the two halves the GraphQL document takes separately', () => {
    expect(splitNameWithOwner('mango/mangostudio')).toEqual({
      owner: 'mango',
      name: 'mangostudio',
    });
  });

  it('refuses anything that is not an owner/name reference', () => {
    for (const value of ['mangostudio', '/mangostudio', 'mango/', '']) {
      expect(() => splitNameWithOwner(value)).toThrow(TypeError);
    }
  });
});
