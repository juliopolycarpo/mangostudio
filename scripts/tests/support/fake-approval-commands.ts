import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { CanaryApprovalCommands } from '../../lib/canary-approval-services';
import type { GhCommandResult } from '../../lib/canary-github';
import type { CanarySource } from '../../lib/canary-source';
import type { DistributionManifest } from '../../lib/distribution-manifest';
import { createReleaseAssetPlan, selectCanaryAssets } from '../../lib/release-assets';
import { FakeQualificationApi, qualifiedSource } from './fake-qualification-api';
import { ghFailure, ghHttp, ghJson, ghPages } from './scripted-gh-runner';

const PREFIX = `repos/${qualifiedSource.repository}/`;

export const approvalVersion = '1.0.0-canary.aaaaaaa';
/** The revision of canary.yml that approves; not the application source. */
export const approvalRevision = 'f'.repeat(40);

/** The frozen selection of {@link qualifiedSource}, with the fields the source job adds. */
export const approvalSource: CanarySource = {
  repository: qualifiedSource.repository,
  sourceSha: qualifiedSource.sourceSha,
  runId: qualifiedSource.runId,
  runAttempt: qualifiedSource.runAttempt,
  runNumber: 20,
  workflowId: 42,
  workflowPath: '.github/workflows/ci.yml',
  runUrl: `https://github.com/${qualifiedSource.repository}/actions/runs/${qualifiedSource.runId}`,
};

const sha256 = (bytes: string | Uint8Array): string =>
  createHash('sha256').update(bytes).digest('hex');

/** What {@link FakeApprovalCommands} answers from. Plain data, so a CLI test can hand it to a child process. */
export interface FakeApprovalState {
  /** JSON bodies by API path below the repository; the empty path is the repository itself. */
  readonly values: Record<string, unknown>;
  /** `gh` failures by the same path, answered before `values`. */
  readonly failures: Record<string, string>;
  /** Base64 of the checksum bundle CI published. */
  readonly bundle: string;
  /** stderr of `gh attestation verify`; absent when provenance verifies. */
  attestationError?: string;
  /** stderr of the checksum download script; absent when it succeeds. */
  downloadError?: string;
}

/**
 * GitHub and `unzip` for one version that no earlier run approved: a qualified CI run, its three
 * distribution artifacts and no release. Tests change `values` or set a failure to break one thing.
 * @example const state = await freshApprovalState(); state.failures['actions/workflows/ci.yml'] = 'gh: (HTTP 403)';
 */
export async function freshApprovalState(): Promise<FakeApprovalState> {
  const { runId, sourceSha, repository, pushBeforeSha } = qualifiedSource;
  const file = Buffer.from('original build');
  const selection = selectCanaryAssets(createReleaseAssetPlan({ version: approvalVersion }));
  const names = [...selection.archives, ...selection.rawBinaries, ...selection.scripts];
  const sums = names.map((name) => `${sha256(file)}  ${name}\n`).join('');
  const manifest: DistributionManifest = {
    schemaVersion: 5,
    sourceSha,
    packageVersion: approvalVersion,
    dirty: false,
    channel: 'canary',
    runtimeProfile: 'shipping',
    bunVersion: '1.4.4',
    bunRevision: 'b'.repeat(40),
    targets: [],
    files: [
      ...names.map((name) => ({
        path: `release-assets/${name}`,
        size: file.byteLength,
        sha256: sha256(file),
      })),
      { path: 'release-assets/SHA256SUMS', size: Buffer.byteLength(sums), sha256: sha256(sums) },
    ],
  };
  const bundle = await new Bun.Archive(
    {
      'distribution-manifest.json': JSON.stringify(manifest),
      'release-assets/SHA256SUMS': sums,
      'ci-push-context.json': JSON.stringify({
        repository,
        before: pushBeforeSha,
        after: sourceSha,
        event: 'push',
        ref: 'refs/heads/main',
      }),
    },
    { compress: 'gzip' }
  ).bytes();

  const values = Object.fromEntries(new FakeQualificationApi().values);
  const run = {
    ...(values[`actions/runs/${runId}/attempts/2`] as object),
    html_url: approvalSource.runUrl,
    created_at: '2026-11-28T08:59:00Z',
    repository: { id: 5, full_name: repository },
    head_repository: { id: 5, full_name: repository },
  };
  const artifacts = ['checksums', 'assets', 'npm'].map((scope, index) => ({
    id: index + 1,
    name: `distribution-${scope}-${sourceSha.slice(0, 12)}-${approvalVersion}-${'b'.repeat(12)}`,
    digest: `sha256:${sha256(bundle)}`,
    expired: false,
    created_at: '2026-11-28T09:05:00Z',
    workflow_run: {
      id: runId,
      repository_id: 5,
      head_repository_id: 5,
      head_sha: sourceSha,
      head_branch: 'main',
    },
  }));
  const jobs = `actions/runs/${runId}/jobs?filter=all&per_page=30`;
  const runJobs = (values[jobs] as object[]).map((job) => ({ ...job, head_sha: sourceSha }));
  Object.assign(values, {
    '': { id: 5, full_name: repository },
    'releases?per_page=100': [],
    'actions/workflows/ci.yml': { id: 42, path: '.github/workflows/ci.yml', state: 'active' },
    'actions/workflows/canary.yml': {
      id: 20,
      path: '.github/workflows/canary.yml',
      state: 'active',
    },
    'actions/workflows/20/runs?branch=main&per_page=100': [],
    [`actions/workflows/42/runs?branch=main&event=push&head_sha=${sourceSha}&per_page=100`]: [run],
    [`actions/runs/${runId}/attempts/2`]: run,
    [jobs]: runJobs,
    [`actions/runs/${runId}/artifacts?per_page=100`]: artifacts,
    // What the checksum download reads again before it trusts the artifact.
    'actions/artifacts/1': artifacts[0],
    [`actions/runs/${runId}/attempts/1/jobs?per_page=100`]: runJobs,
  });
  return { values, failures: {}, bundle: Buffer.from(bundle).toString('base64') };
}

/** Named fake of the commands an approval runs, over a {@link FakeApprovalState}. */
export class FakeApprovalCommands implements CanaryApprovalCommands {
  readonly calls: string[][] = [];

  constructor(readonly state: FakeApprovalState) {}

  run(command: readonly string[], env: Readonly<Record<string, string>> = {}): GhCommandResult {
    this.calls.push([...command]);
    const [program, ...args] = command;
    if (program === 'gh' && args[0] === 'attestation') {
      const { attestationError } = this.state;
      return attestationError ? ghFailure(attestationError) : ghJson({});
    }
    if (program === 'gh' && args[0] === 'api') return this.api(args);
    if (program === 'bun' && args[0]?.endsWith('/download-approved-distribution.ts')) {
      if (this.state.downloadError) return ghFailure(this.state.downloadError);
      writeFileSync(
        join(env.DOWNLOAD_DIR ?? '', 'distribution-bundle.tar.gz'),
        Buffer.from(this.state.bundle, 'base64')
      );
      return ghJson({});
    }
    // The artifact ZIP of this fixture is the bundle itself.
    if (program === 'unzip') {
      const listing = args[0] === '-Z1';
      const stdout = listing ? 'distribution-bundle.tar.gz\n' : this.state.bundle;
      return { exitCode: 0, stdout: Buffer.from(stdout, listing ? 'utf8' : 'base64'), stderr: '' };
    }
    throw new Error(`Unexpected fake approval command: ${JSON.stringify(command)}`);
  }

  private api(args: readonly string[]): GhCommandResult {
    const path = (args.at(-1) ?? '').replace(PREFIX.slice(0, -1), '').replace(/^\//, '');
    const failure = this.state.failures[path];
    if (failure) return ghFailure(failure);
    if (/^actions\/artifacts\/\d+\/zip$/.test(path)) {
      return { exitCode: 0, stdout: Buffer.from(this.state.bundle, 'base64'), stderr: '' };
    }
    // The approval listing adds the date the source run started.
    const body = this.state.values[path.replace(/&created=>=.*$/, '')];
    if (!args.includes('--paginate')) {
      if (args.includes('--include')) {
        return body === undefined ? ghHttp(404, { message: 'Not Found' }) : ghHttp(200, body);
      }
      return body === undefined ? ghFailure(`gh: Not Found (HTTP 404) ${path}`) : ghJson(body);
    }
    if (!Array.isArray(body)) throw new Error(`Unexpected fake GitHub listing: ${path}`);
    const key = /\/(jobs|artifacts|runs)\?/.exec(path)?.[1];
    if (key === undefined) return ghPages([body]);
    return ghPages([{ total_count: body.length, [key === 'runs' ? 'workflow_runs' : key]: body }]);
  }
}

/** The source of a `gh` or `unzip` executable that answers from the state file `FAKE_APPROVAL_STATE` names. */
export const fakeApprovalExecutable = (program: 'gh' | 'unzip'): string => `#!/usr/bin/env bun
import { readFileSync, writeFileSync } from 'node:fs';
import { FakeApprovalCommands } from ${JSON.stringify(import.meta.path)};
const state = JSON.parse(readFileSync(process.env.FAKE_APPROVAL_STATE, 'utf8'));
const result = new FakeApprovalCommands(state).run([${JSON.stringify(program)}, ...process.argv.slice(2)]);
writeFileSync(1, result.stdout);
writeFileSync(2, result.stderr);
process.exitCode = result.exitCode;
`;
