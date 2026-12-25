import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { type CanaryApprovalDependencies, loadCanaryApproval } from './canary-approval';
import type { CanaryApprovalPreparationServices } from './canary-approval-preparation';
import { createCanaryGhApi } from './canary-gh-api';
import {
  CanaryGitHub,
  describeGhStderr,
  type GhCommandResult,
  type GhCommandRunner,
  redactCredentials,
} from './canary-github';
import { resolveCanaryPromotionSource } from './canary-promotion-source';
import { type CanarySource, sameCanarySource, selectCanarySource } from './canary-source';
import { qualifyCanarySource } from './canary-validation';

const COMMAND_TIMEOUT_MS = 15 * 60_000;
/** Above the 64 MiB an approval payload may hold, so an oversized one is reported by its size. */
const COMMAND_OUTPUT_LIMIT = 65 * 1024 * 1024;
const APPROVAL_PAYLOAD_LIMIT = 64 * 1024 * 1024;

/** The commands an approval runs: `gh`, `unzip` and the checksum download script. */
export interface CanaryApprovalCommands {
  run(command: readonly string[], env?: Readonly<Record<string, string>>): GhCommandResult;
}

/** The real processes behind `CanaryApprovalCommands`; tests inject a named fake instead. */
const canaryApprovalCommands: CanaryApprovalCommands = {
  run(command, env) {
    const result = Bun.spawnSync({
      cmd: [...command],
      env: { ...process.env, ...env },
      stdin: 'ignore',
      timeout: COMMAND_TIMEOUT_MS,
      maxBuffer: COMMAND_OUTPUT_LIMIT,
    });
    return { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr.toString() };
  },
};

/**
 * Read the exact frozen CI attempt and refuse it unless every field still names the selection.
 * Each caller passes its own client, so one step's retries never spend another step's wait budget.
 */
async function requireFrozenRun(github: CanaryGitHub, selected: CanarySource): Promise<void> {
  const identity = await github.getJson(
    `repos/${selected.repository}/actions/runs/${selected.runId}/attempts/${selected.runAttempt}`
  );
  if (identity.status !== 200)
    throw new Error(
      `Frozen CI identity unavailable: expected HTTP 200; received ${identity.status}`
    );
  const actual = selectCanarySource([identity.body], selected.repository, selected.workflowId);
  if (!sameCanarySource(actual, selected))
    throw new Error(
      `Frozen CI identity mismatch: expected ${JSON.stringify(selected)}; received ${JSON.stringify(actual)}`
    );
}

/**
 * The run attempt alone. The resolver and the qualifier copy their input into the receipt that is
 * published, so the rest of the selection must not travel with it.
 */
function frozenAttempt({ repository, runId, runAttempt, sourceSha }: CanarySource) {
  return { repository, runId, runAttempt, sourceSha };
}

/**
 * The `error:` line Bun prints for an uncaught error, without the source excerpt and stack around
 * it. The script lets `gh` write to the same stderr, so the whole text is only the fallback.
 */
function childError(stderr: string): string {
  return describeGhStderr(/^error: (.*)/m.exec(stderr)?.[1] ?? stderr);
}

/**
 * Acquisition and qualification over the authenticated GitHub CLI, in this process. `scratch` is a
 * private directory the caller creates and removes.
 * @example await prepareCanaryApproval(input, createCanaryApprovalServices('owner/repo', scratch));
 */
export function createCanaryApprovalServices(
  repository: string,
  scratch: string,
  commands: CanaryApprovalCommands = canaryApprovalCommands
): CanaryApprovalPreparationServices {
  const gh: GhCommandRunner = { run: (args) => commands.run(['gh', ...args]) };
  let sequence = 0;
  const scratchFile = (name: string, bytes: Uint8Array): string => {
    const file = join(scratch, `${sequence++}-${name}`);
    writeFileSync(file, bytes);
    return file;
  };
  const github = new CanaryGitHub(repository, gh);
  const deps: CanaryApprovalDependencies = {
    github,
    async verifyAttestation(bytes, policy) {
      const result = gh.run([
        'attestation',
        'verify',
        scratchFile('subject.bin', bytes),
        '--repo',
        repository,
        '--signer-workflow',
        `${repository}/.github/workflows/${policy.workflow}`,
        '--source-digest',
        policy.sourceSha,
        '--source-ref',
        policy.sourceRef,
        '--signer-digest',
        policy.signerSha,
      ]);
      if (result.exitCode !== 0)
        throw new Error(
          `Approval provenance refused: expected ${policy.workflow} from ${policy.sourceRef}@${policy.sourceSha} | received: gh exit ${result.exitCode} | stderr: ${describeGhStderr(result.stderr)}`
        );
      await Promise.resolve();
    },
    async unzip(bytes) {
      const file = scratchFile('approval.zip', bytes);
      const listing = commands.run(['unzip', '-Z1', file]);
      if (listing.exitCode !== 0)
        throw new Error('Invalid approval ZIP: expected readable archive');
      const names = Buffer.from(listing.stdout)
        .toString()
        .replace(/\r?\n$/, '')
        .split(/\r?\n/);
      if (names.length !== 1 || names[0] !== 'approval.tar.gz')
        throw new Error('Invalid approval ZIP: expected sole flat approval.tar.gz');
      const unpacked = commands.run(['unzip', '-p', file, 'approval.tar.gz']);
      if (unpacked.exitCode !== 0 || unpacked.stdout.byteLength > APPROVAL_PAYLOAD_LIMIT)
        throw new Error('Invalid approval ZIP: expected bounded approval.tar.gz payload');
      return await Promise.resolve(new Map([['approval.tar.gz', unpacked.stdout]]));
    },
    async resolveDistribution(selected, version) {
      await requireFrozenRun(github, selected);
      return resolveCanaryPromotionSource(frozenAttempt(selected), version, createCanaryGhApi(gh));
    },
    async downloadCiChecksums(distribution) {
      const approval = distribution.checksums;
      const directory = join(scratch, 'ci-checksums');
      mkdirSync(directory, { recursive: true });
      // A process of its own because this is the script the download-distribution action runs, and
      // the gh it starts writes to an inherited stderr. Captured here, that text is redacted.
      const result = commands.run(['bun', './scripts/ci/download-approved-distribution.ts'], {
        GITHUB_REPOSITORY: approval.repository,
        SOURCE_SHA: approval.sourceSha,
        APPROVED_RUN_ID: String(approval.runId),
        APPROVED_RUN_ATTEMPT: String(approval.runAttempt),
        PRODUCER_ATTEMPT: String(approval.producerAttempt),
        ARTIFACT_ID: String(approval.artifactId),
        ARTIFACT_NAME: approval.artifactName,
        ARTIFACT_DIGEST: approval.digest,
        RUNTIME_PROFILE: 'shipping',
        VERIFY_ATTESTATION: 'true',
        DOWNLOAD_DIR: directory,
      });
      if (result.exitCode !== 0)
        throw new Error(
          `Original CI checksums unavailable or invalid: recover approved artifact bytes; rebuilding a partial version is forbidden | received: exit ${result.exitCode} | error: ${childError(result.stderr)}`
        );
      const bundles = readdirSync(directory).filter((name) => /\.tar(?:\.gz)?$/.test(name));
      if (bundles.length !== 1 || !bundles[0])
        throw new Error(
          `CI checksum download: expected sole verified bundle; received ${JSON.stringify(bundles)}`
        );
      return await Promise.resolve(readFileSync(join(directory, bundles[0])));
    },
  };
  return {
    acquire: (source, version, executionRevision, expectedApprovalSha256) =>
      loadCanaryApproval(source, version, executionRevision, deps, expectedApprovalSha256),
    async qualify(selected, verifiedPushBeforeSha) {
      await requireFrozenRun(new CanaryGitHub(repository, gh), selected);
      return qualifyCanarySource(
        {
          ...frozenAttempt(selected),
          ...(verifiedPushBeforeSha ? { pushBeforeSha: verifiedPushBeforeSha } : {}),
        },
        createCanaryGhApi(gh)
      );
    },
  };
}

/** Longest refusal printed. Its middle goes first: the end is where a refusal says how to recover. */
const REFUSAL_LIMIT = 8_000;

/**
 * The line a refused approval prints: the error's own text with credentials and URLs redacted. It
 * stays on one line behind a fixed prefix, so a GitHub value inside it cannot start a workflow
 * command.
 * @example console.error(describeApprovalRefusal(error));
 */
export function describeApprovalRefusal(error: unknown): string {
  const text = redactCredentials(error instanceof Error ? error.message : String(error));
  const shown =
    text.length > REFUSAL_LIMIT
      ? `${text.slice(0, REFUSAL_LIMIT / 2)} [...] ${text.slice(-REFUSAL_LIMIT / 2)}`
      : text;
  return `Canary approval refused: ${shown || 'the error has no message'}`;
}
