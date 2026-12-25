import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { prepareCanaryApproval } from '../lib/canary-approval-preparation';
import {
  createCanaryApprovalServices,
  describeApprovalRefusal,
} from '../lib/canary-approval-services';
import {
  approvalRevision,
  approvalSource,
  approvalVersion,
  FakeApprovalCommands,
  fakeApprovalExecutable,
  type FakeApprovalState,
  freshApprovalState,
} from './support/fake-approval-commands';
import { fakeCliEnvironment, useFakeCli } from './support/fake-cli';
import { earlierGreen, qualifiedSource } from './support/fake-qualification-api';
import { useScratchDirs } from './support/scratch-dirs';

const installFakeCli = useFakeCli();
const makeDir = useScratchDirs();

const TOKEN = 'ghp_supersecretDoNotExpose012345678901234567';
const RUN_JOBS = 'actions/runs/100/jobs?filter=all&per_page=30';
const ownRuns = (workflowId: number) =>
  `actions/workflows/${workflowId}/runs?branch=main&event=push&head_sha=${qualifiedSource.sourceSha}&per_page=100`;

async function prepare(state: FakeApprovalState, expectedApprovalSha256?: string) {
  const commands = new FakeApprovalCommands(state);
  const services = createCanaryApprovalServices(
    approvalSource.repository,
    makeDir('canary-approval-services-'),
    commands
  );
  const prepared = prepareCanaryApproval(
    {
      source: approvalSource,
      version: approvalVersion,
      executionRevision: approvalRevision,
      producerAttempt: 1,
      expectedApprovalSha256,
    },
    services
  );
  return {
    commands,
    prepared: await prepared.catch((error: unknown) => describeApprovalRefusal(error)),
  };
}

test('approves a fresh version from one qualified CI run', async () => {
  const { prepared } = await prepare(await freshApprovalState());
  if (typeof prepared === 'string') throw new Error(`expected an approval | received: ${prepared}`);
  expect(prepared.acquisition.origin).toBe('ci');
  expect(prepared.receipt.selectedRun).toEqual(approvalSource);
  // The receipt is published: an artifact pointer holds these fields and nothing else.
  expect(prepared.receipt.distribution.npm).toEqual({
    repository: approvalSource.repository,
    runId: 100,
    runAttempt: 2,
    sourceSha: approvalSource.sourceSha,
    producerAttempt: 1,
    artifactId: 3,
    artifactName: `distribution-npm-${'a'.repeat(12)}-${approvalVersion}-${'b'.repeat(12)}`,
    digest: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
  });
  // The push range comes from the attested bundle, never from the environment.
  expect(prepared.currentQualification.source).toEqual(qualifiedSource);
  expect(prepared.currentQualification.laneCoverage?.cargo.ranOnSource).toBe(true);
});

interface RefusalCase {
  readonly name: string;
  readonly change: (state: FakeApprovalState) => void;
  /** Parts the operator must read, in order of appearance. */
  readonly expected: readonly string[];
}

const refusals: readonly RefusalCase[] = [
  {
    name: 'GitHub not answering the jobs listing',
    change: (state) => {
      state.failures[RUN_JOBS] = 'gh: Forbidden (HTTP 403)';
    },
    expected: [
      `GitHub API GET repos/owner/repo/${RUN_JOBS} (all pages)`,
      'gh: Forbidden (HTTP 403)',
    ],
  },
  {
    name: 'an expired distribution artifact',
    change: (state) => {
      const listing = state.values['actions/runs/100/artifacts?per_page=100'] as object[];
      state.values['actions/runs/100/artifacts?per_page=100'] = listing.map((artifact) => ({
        ...artifact,
        expired: true,
      }));
    },
    expected: ['Distribution artifact expired: expected false | received true'],
  },
  {
    name: 'a checksum download that failed',
    change: (state) => {
      state.downloadError = `12 | throw new Error(\nerror: Artifact 1: download failed with exit code 4\n      at fetchArtifactZip`;
    },
    expected: [
      'Original CI checksums unavailable or invalid: recover approved artifact bytes',
      'received: exit 1 | error: Artifact 1: download failed with exit code 4',
    ],
  },
  {
    name: 'provenance that does not verify',
    change: (state) => {
      state.attestationError = 'Error: no attestations found';
    },
    expected: [
      'Approval provenance refused: expected distribution-build.yml',
      'no attestations found',
    ],
  },
  {
    name: 'a frozen run that changed identity',
    change: (state) => {
      const path = 'actions/runs/100/attempts/2';
      state.values[path] = { ...(state.values[path] as object), run_number: 99 };
    },
    expected: ['Frozen CI identity mismatch', '"runNumber":20', '"runNumber":99'],
  },
  {
    name: 'workflow bytes that changed on main',
    change: (state) => {
      state.values[`contents/.github/workflows/ci.yml?ref=${qualifiedSource.sourceSha}`] = {
        encoding: 'base64',
        content: Buffer.from('name: older CI').toString('base64'),
      };
    },
    // Nothing in canary.yml selects another source (#2725), so the refusal names the way out.
    expected: [
      'ci.yml: source validation contract differs from qualification revision',
      'Wait for a successful main CI run at a commit with the current workflows, then run Canary again',
    ],
  },
  {
    name: 'a skipped lane that no main run covers',
    change: (state) => {
      state.values[ownRuns(43)] = [];
      for (const event of ['push', 'workflow_dispatch'])
        state.values[
          `actions/workflows/43/runs?branch=main&event=${event}&status=success&per_page=20`
        ] = { total_count: 0, workflow_runs: [] };
    },
    expected: [
      'cargo-shim.yml: expected a covering main run',
      'To recover, re-run the cancelled or failed cargo-shim.yml run',
      'then run Canary again',
    ],
  },
  {
    name: 'CodeQL Rust analyses that main never covered',
    change: (state) => {
      const path = 'actions/runs/45/jobs?filter=all&per_page=30';
      state.values[path] = (state.values[path] as object[]).slice(0, 1);
      state.values[`contents/scripts/lib/ci-lanes.ts?ref=${qualifiedSource.sourceSha}`] = {
        encoding: 'base64',
        content: readFileSync('scripts/lib/ci-lanes.ts').toString('base64'),
      };
      state.values[
        'code-scanning/analyses?ref=refs/heads/main&tool_name=CodeQL&per_page=100&page=1'
      ] = [];
    },
    expected: [
      'codeql.yml run 45: Rust analyses were skipped',
      'no earlier or later main analysis',
    ],
  },
  {
    name: 'a runtime build that reused a base without a record',
    change: (state) => {
      state.values[RUN_JOBS] = (state.values[RUN_JOBS] as { name: string }[]).map((job) =>
        job.name.startsWith('Distribution / Runtime / ')
          ? {
              ...job,
              steps: [{ name: 'Use reused runtime base', number: 1, conclusion: 'success' }],
            }
          : job
      );
    },
    expected: ['Invalid runtime linux-x64 reuse records of run 100: expected exactly one'],
  },
];

describe('a refused approval', () => {
  test.each(refusals)('names its own cause: $name', async ({ change, expected }) => {
    const state = await freshApprovalState();
    change(state);
    const { prepared } = await prepare(state);
    if (typeof prepared !== 'string') throw new Error('expected a refusal | received: an approval');
    expect(prepared).toStartWith('Canary approval refused: ');
    let from = 0;
    for (const part of expected) {
      const at = prepared.indexOf(part, from);
      expect(at, `${JSON.stringify(part)} in ${prepared}`).toBeGreaterThan(-1);
      from = at + part.length;
    }
  });

  test('stops at a publisher pin before it reads the CI distribution', async () => {
    const { prepared, commands } = await prepare(await freshApprovalState(), '0'.repeat(64));
    expect(prepared).toContain('refusing new approval');
    expect(commands.calls.filter((call) => call.at(-1)?.endsWith('workflows/ci.yml'))).toEqual([]);
  });

  test.each([
    ['gh', (state: FakeApprovalState, text: string) => (state.failures[RUN_JOBS] = text)],
    ['the download', (state: FakeApprovalState, text: string) => (state.downloadError = text)],
    [
      'the attestation',
      (state: FakeApprovalState, text: string) => (state.attestationError = text),
    ],
  ])('prints neither credentials nor signed URLs from %s', async (_from, fail) => {
    const state = await freshApprovalState();
    fail(state, `Authorization: Bearer ${TOKEN}\nGET https://example.invalid/a.zip?sig=${TOKEN}\n`);
    const { prepared } = await prepare(state);
    expect(prepared).toContain('Bearer <redacted> GET <url>');
    expect(prepared).not.toContain(TOKEN);
  });
});

describe('describeApprovalRefusal', () => {
  test('keeps a workflow command from a GitHub value off the start of a line', () => {
    expect(describeApprovalRefusal(new Error('received\n::set-output name=x::y'))).toBe(
      'Canary approval refused: received ::set-output name=x::y'
    );
  });

  test('cuts the middle of a long refusal and keeps the recovery at its end', () => {
    const shown = describeApprovalRefusal(
      new Error(`cause ${'x'.repeat(20_000)} then run Canary again`)
    );
    expect(shown.length).toBeLessThan(8_100);
    expect(shown).toStartWith('Canary approval refused: cause x');
    expect(shown).toEndWith('x then run Canary again');
  });
});

describe('prepare-canary-approval.ts', () => {
  function runCli(state: FakeApprovalState, env: Record<string, string> = {}) {
    const directory = makeDir('canary-approval-cli-');
    const statePath = join(directory, 'state.json');
    writeFileSync(statePath, JSON.stringify(state));
    installFakeCli(directory, 'gh', fakeApprovalExecutable('gh'));
    installFakeCli(directory, 'unzip', fakeApprovalExecutable('unzip'));
    const output = join(directory, 'output');
    const githubOutput = join(directory, 'github-output');
    const {
      repository,
      sourceSha,
      runId,
      runAttempt,
      runNumber,
      runUrl,
      workflowId,
      workflowPath,
    } = approvalSource;
    const result = Bun.spawnSync([process.execPath, './scripts/ci/prepare-canary-approval.ts'], {
      env: {
        ...fakeCliEnvironment(directory),
        FAKE_APPROVAL_STATE: statePath,
        REPO: repository,
        VERSION: approvalVersion,
        GITHUB_SHA: approvalRevision,
        GITHUB_RUN_ATTEMPT: '2',
        OUTPUT_DIR: output,
        GITHUB_OUTPUT: githubOutput,
        // The shape `toJSON(needs.source.outputs)` has in canary.yml.
        SOURCE_OUTPUTS_JSON: JSON.stringify({
          repository,
          source_sha: sourceSha,
          run_id: String(runId),
          run_attempt: String(runAttempt),
          run_number: String(runNumber),
          run_url: runUrl,
          workflow_id: String(workflowId),
          workflow_path: workflowPath,
          version: approvalVersion,
          channel: 'canary',
        }),
        EXPECTED_APPROVAL_SHA256: '',
        // Not an input any more: only the attested bundle states the push range.
        VERIFIED_PUSH_BEFORE_SHA: earlierGreen,
        ...env,
      },
    });
    return { result, output, githubOutput };
  }

  test('writes every file and output the later steps of canary.yml read', async () => {
    const { result, output, githubOutput } = runCli(await freshApprovalState());
    expect(result.stderr.toString()).toBe('');
    expect(result.exitCode).toBe(0);

    const outputs = Object.fromEntries(
      readFileSync(githubOutput, 'utf8')
        .trimEnd()
        .split('\n')
        .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)])
    );
    const workflow = readFileSync('.github/workflows/canary.yml', 'utf8');
    const read = [...workflow.matchAll(/steps\.approved\.outputs\.(\w+)/g)].map(([, name]) => name);
    expect(Object.keys(outputs).sort()).toEqual([...new Set(read)].sort() as string[]);

    const sha256 = (name: string) =>
      createHash('sha256')
        .update(readFileSync(join(output, name)))
        .digest('hex');
    expect(outputs).toMatchObject({
      approval_origin: 'ci',
      approval_payload_sha256: sha256('approval.tar.gz'),
      approval_artifact_name: `canary-approval-${approvalSource.sourceSha}-${approvalVersion}-${sha256('approval.tar.gz')}-2`,
      expected_release_sha256: sha256('expected-release.json'),
      manifest_sha256: sha256('distribution-manifest.json'),
      approval_execution_revision: approvalRevision,
      approved_run_id: '100',
      approved_run_attempt: '2',
      builder_attempt: '1',
      built_at: '2026-11-28T09:10:00Z',
      checksums_id: '1',
      assets_id: '2',
      npm_id: '3',
    });
    const qualification = JSON.parse(outputs.qualification_json ?? '');
    expect(qualification.current.source).toEqual(qualifiedSource);
    expect(qualification.original).toEqual(qualification.current);
    expect(JSON.parse(readFileSync(join(output, 'promotion.json'), 'utf8')).qualification).toEqual(
      qualification.current
    );
    expect(existsSync(join(output, 'promotion-checksums.tar.gz'))).toBe(true);
    expect(readFileSync(join(output, 'assets/SHA256SUMS'), 'utf8')).toContain(
      'promotion-approval.tar.gz'
    );
    // Every read starts a fake gh, which is a launcher and a Bun start on Windows (#2661).
  }, 120_000);

  test('prints the cause of a refusal and approves nothing', async () => {
    const state = await freshApprovalState();
    state.failures['actions/workflows/ci.yml'] = `gh: Bad credentials (HTTP 401) Bearer ${TOKEN}`;
    const { result, output, githubOutput } = runCli(state);
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toBe(
      'Canary approval refused: GitHub API GET repos/owner/repo/actions/workflows/ci.yml: expected successful gh exit 0 | received: exit 1 | stderr: gh: Bad credentials (HTTP 401) Bearer <redacted>\n'
    );
    expect(result.stdout.toString()).toBe('');
    expect(existsSync(join(output, 'approval.tar.gz'))).toBe(false);
    expect(existsSync(githubOutput)).toBe(false);
  }, 60_000);
});
