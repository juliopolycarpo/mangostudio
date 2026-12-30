import { describe, expect, test } from 'bun:test';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

import { restoreFuzzCorpus, selectCorpusArtifact } from '../ci/restore-fuzz-corpus';
import { archiveMembers, writeArchive } from '../lib/archive-creation';
import { ARTIFACT_DOWNLOAD_RETRY_POLICY, GitHubRetry } from '../lib/github-retry';
import type { BoundedRunner } from '../lib/run-artifact';
import { sha256OfBytes } from '../lib/script-guards';
import { fakeCliEnvironment, useFakeCli } from './support/fake-cli';
import { readText } from './support/read-text';
import { useScratchDirs } from './support/scratch-dirs';
import { RecordedRetryEnvironment } from './support/scripted-github-http';

const makeDir = useScratchDirs();
const installFakeCli = useFakeCli();

const REPOSITORY = 'owner/repo';
const DIGEST = `sha256:${'a'.repeat(64)}`;

function artifact(id: number, overrides: Record<string, unknown> = {}, branch = 'main', head = 1) {
  return {
    id,
    name: 'fuzz-validate',
    digest: DIGEST,
    expired: false,
    workflow_run: {
      id: id * 10,
      head_branch: branch,
      repository_id: 1,
      head_repository_id: head,
    },
    ...overrides,
  };
}

describe('selectCorpusArtifact', () => {
  test('takes the newest live artifact of a run on main of this repository', () => {
    const artifacts = [
      artifact(3),
      artifact(4),
      artifact(5, { expired: true }),
      artifact(6, {}, 'fuzz/new-target'),
      artifact(7, {}, 'main', 2),
      artifact(8, { name: 'fuzz-validate-old' }),
    ];
    expect(selectCorpusArtifact({ artifacts }, 'fuzz-validate')).toEqual({
      id: 4,
      digest: DIGEST,
      runId: 40,
    });
  });

  test('no candidate means a cold start, and a body without the array is an error', () => {
    expect(selectCorpusArtifact({ artifacts: [] }, 'fuzz-validate')).toBeUndefined();
    expect(() => selectCorpusArtifact({ message: 'Not Found' }, 'fuzz-validate')).toThrow(
      'expected an object with an "artifacts" array | received {"message":"Not Found"}'
    );
  });

  test('refuses an artifact without a full digest', () => {
    expect(() =>
      selectCorpusArtifact({ artifacts: [artifact(3, { digest: null })] }, 'fuzz-validate')
    ).toThrow('sha256:<64 lowercase hex> digest | received id 3, run 30, digest null');
  });
});

/** `gh api` for one artifact listing and one ZIP, failing the first `failures` listings. */
class FakeArtifactCli {
  readonly requests: string[] = [];
  constructor(
    private readonly listing: unknown,
    private readonly zip?: string,
    private failures = 0
  ) {}

  readonly run: BoundedRunner = (command, options) => {
    const path = command[2] ?? '';
    this.requests.push(path);
    if (options.stdoutFile !== undefined) {
      if (this.zip === undefined) throw new Error(`Unexpected fake ZIP download ${path}`);
      copyFileSync(this.zip, options.stdoutFile);
      return Promise.resolve({ exitCode: 0, timedOut: false, stdout: '' });
    }
    if (this.failures > 0) {
      this.failures -= 1;
      return Promise.resolve({ exitCode: 1, timedOut: false, stdout: '' });
    }
    return Promise.resolve({
      exitCode: 0,
      timedOut: false,
      stdout: JSON.stringify(this.listing),
    });
  };
}

async function uploadedZip(files: Readonly<Record<string, string>>) {
  const directory = makeDir('fuzz-corpus-upload-');
  const tree = join(directory, 'tree');
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(tree, name)), { recursive: true });
    writeFileSync(join(tree, name), content);
  }
  const zip = join(directory, 'artifact.zip');
  await writeArchive(zip, archiveMembers(tree, ''), { format: 'zip' });
  return { zip, digest: `sha256:${sha256OfBytes(readFileSync(zip))}` };
}

function restore(cli: FakeArtifactCli, corpusRoot: string) {
  const lines: string[] = [];
  const done = restoreFuzzCorpus({
    repository: REPOSITORY,
    target: 'validate',
    corpusRoot,
    scratchRoot: makeDir('fuzz-corpus-scratch-'),
    retry: new GitHubRetry(ARTIFACT_DOWNLOAD_RETRY_POLICY, new RecordedRetryEnvironment()),
    run: cli.run,
    log: (line) => lines.push(line),
  });
  return { done, lines };
}

describe('restoreFuzzCorpus', () => {
  test('puts the uploaded inputs in the target corpus and leaves crashing inputs out', async () => {
    const { zip, digest } = await uploadedZip({
      'corpus/validate/aaaa': 'one',
      'corpus/validate/bbbb': 'two',
      'artifacts/validate/crash-cccc': 'boom',
    });
    const cli = new FakeArtifactCli({ artifacts: [artifact(4, { digest })] }, zip, 1);
    const corpusRoot = join(makeDir('fuzz-corpus-root-'), 'corpus');
    const { done, lines } = restore(cli, corpusRoot);
    expect(await done).toBe(2);
    expect(readdirSync(corpusRoot)).toEqual(['validate']);
    expect(readdirSync(join(corpusRoot, 'validate')).sort()).toEqual(['aaaa', 'bbbb']);
    expect(readFileSync(join(corpusRoot, 'validate', 'bbbb'), 'utf8')).toBe('two');
    expect(lines.at(-1)).toBe('Restored 2 inputs for validate from run 40');
    const listing = `repos/${REPOSITORY}/actions/artifacts?name=fuzz-validate&per_page=100`;
    expect(cli.requests).toEqual([listing, listing, `repos/${REPOSITORY}/actions/artifacts/4/zip`]);
  });

  test('starts cold when main uploaded nothing', async () => {
    const corpusRoot = join(makeDir('fuzz-corpus-root-'), 'corpus');
    const { done, lines } = restore(new FakeArtifactCli({ artifacts: [] }), corpusRoot);
    expect(await done).toBe(0);
    expect(lines).toEqual(['No fuzz-validate artifact from main; starting from an empty corpus']);
  });

  // A cold start here would upload a small corpus that the next night prefers to the kept one.
  test('a listing that keeps failing or a damaged ZIP fails and restores nothing', async () => {
    const { zip } = await uploadedZip({ 'corpus/validate/aaaa': 'one' });
    const corpusRoot = join(makeDir('fuzz-corpus-root-'), 'corpus');
    await expect(
      restore(new FakeArtifactCli({ artifacts: [] }, undefined, 2), corpusRoot).done
    ).rejects.toThrow('expected gh exit 0 within 15000 ms | received exit 1');
    await expect(
      restore(new FakeArtifactCli({ artifacts: [artifact(4)] }, zip), corpusRoot).done
    ).rejects.toThrow(`Artifact 4 ZIP digest: expected ${DIGEST}`);
    expect(existsSync(corpusRoot)).toBe(false);
  });
});

interface WorkflowStep {
  readonly name?: string;
  readonly run?: string;
  readonly uses?: string;
  readonly if?: string;
  readonly with?: Record<string, string>;
}

describe('protocol-fuzz.yml keeps its corpus', () => {
  const { jobs } = Bun.YAML.parse(readText('.github/workflows/protocol-fuzz.yml')) as {
    jobs: { fuzz: { permissions: Record<string, string>; steps: WorkflowStep[] } };
  };
  const { steps } = jobs.fuzz;
  const indexOf = (label: string, match: (step: WorkflowStep) => boolean | undefined): number => {
    const index = steps.findIndex(match);
    expect(index, `protocol-fuzz.yml fuzz job: no ${label} step`).toBeGreaterThan(-1);
    return index;
  };

  test('restores before the run and uploads afterwards, whatever the result', () => {
    const restored = indexOf('restore', (step) => step.run?.includes('restore-fuzz-corpus.ts'));
    const fuzzed = indexOf('fuzz run', (step) => step.run?.includes('fuzz run'));
    const uploaded = indexOf('upload', (step) => step.uses?.startsWith('actions/upload-artifact@'));
    expect([restored, fuzzed, uploaded], 'restore, run, upload order').toEqual(
      [restored, fuzzed, uploaded].sort((left, right) => left - right)
    );
    expect(jobs.fuzz.permissions).toEqual({ contents: 'read', actions: 'read' });
    const upload = steps[uploaded];
    expect(upload?.if).toBe('always()');
    expect(upload?.with?.name).toBe('fuzz-$' + '{{ matrix.target }}');
    expect(upload?.with?.path).toContain('fuzz/corpus/$' + '{{ matrix.target }}');
  });

  // The job runs on Linux only, and bash 3.2 on macOS rejects its empty arrays.
  test.skipIf(process.platform !== 'linux').each([
    { crash: false, commands: ['run', 'cmin'] },
    { crash: true, commands: ['run'] },
  ])('minimizes the corpus only after a clean run (crash: $crash)', ({ crash, commands }) => {
    const directory = makeDir('fuzz-workflow-shell-');
    const trace = join(directory, 'trace');
    installFakeCli(
      directory,
      'cargo',
      `#!/usr/bin/env bun\nimport { appendFileSync } from 'node:fs';\nconst args = process.argv.slice(2);\nappendFileSync(process.env.FAKE_CARGO_TRACE, JSON.stringify(args) + '\\n');\nprocess.exit(args[2] === 'run' && process.env.FAKE_CARGO_CRASH === '1' ? 77 : 0);\n`
    );
    const script = steps.find((step) => step.run?.includes('fuzz run'))?.run ?? '';
    const child = Bun.spawnSync(['bash', '-c', script], {
      env: {
        ...fakeCliEnvironment(directory),
        FAKE_CARGO_TRACE: trace,
        FAKE_CARGO_CRASH: crash ? '1' : '0',
        FUZZ_NIGHTLY: 'nightly-2026-01-01',
        TARGET: 'session_frames',
        FEATURES: 'tokio',
        EXTRA_ARGS: '-max_len=16384',
      },
    });
    expect(child.exitCode, child.stderr.toString()).toBe(crash ? 77 : 0);
    const calls = readFileSync(trace, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as string[]);
    expect(calls.map((args) => args[2])).toEqual([...commands]);
    // Both must build the same binary and accept the same input lengths.
    for (const args of calls) {
      expect(args.join(' ')).toContain(
        '--target x86_64-unknown-linux-gnu --features tokio session_frames -- '
      );
      expect(args).toContain('-max_len=16384');
    }
  });
});
