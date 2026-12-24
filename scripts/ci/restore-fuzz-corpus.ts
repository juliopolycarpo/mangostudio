#!/usr/bin/env bun
// Seeds a nightly fuzz job with the corpus an earlier main run uploaded, so the
// five minutes extend the inputs already found instead of finding them again.
//
//   FUZZ_TARGET=decode_line CORPUS_ROOT=crates/mango-protocol/fuzz/corpus \
//     bun --no-install ./scripts/ci/restore-fuzz-corpus.ts
//
// Requires GITHUB_REPOSITORY, GH_TOKEN and `actions: read` on the calling job.

import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { openZipArchive } from '../lib/archive';
import {
  ARTIFACT_DOWNLOAD_RETRY_POLICY,
  GitHubRetry,
  malformedResponse,
} from '../lib/github-retry';
import {
  assertSafeZipEntries,
  type BoundedRunner,
  fetchArtifactZip,
  METADATA_TIMEOUT_MS,
  type RunArtifact,
  runBounded,
} from '../lib/run-artifact';
import { isGitHubRepository, isJsonRecord } from '../lib/script-guards';

const SHA256_DIGEST = /^sha256:[a-f0-9]{64}$/;

/** The artifact protocol-fuzz.yml uploads for one target. Example: fuzzArtifactName('validate') === 'fuzz-validate' */
export function fuzzArtifactName(target: string): string {
  return `fuzz-${target}`;
}

/**
 * The newest unexpired artifact that a run on this repository's own `main` uploaded, or undefined.
 * A branch dispatch and a fork's `main` upload under the same name, and neither may seed the
 * nightly run.
 * @example selectCorpusArtifact({ artifacts: [] }, 'fuzz-validate') // undefined: a cold start
 */
export function selectCorpusArtifact(
  listing: unknown,
  name: string
): (RunArtifact & { readonly runId: number }) | undefined {
  if (!isJsonRecord(listing) || !Array.isArray(listing.artifacts)) {
    throw malformedResponse(
      { request: `GET actions/artifacts?name=${name}` },
      'an object with an "artifacts" array',
      listing
    );
  }
  const candidates = listing.artifacts.filter(isJsonRecord).filter((artifact) => {
    const run = artifact.workflow_run;
    return (
      artifact.name === name &&
      artifact.expired === false &&
      isJsonRecord(run) &&
      run.head_branch === 'main' &&
      run.repository_id === run.head_repository_id
    );
  });
  // Artifact IDs grow with every upload.
  const newest = candidates.sort((left, right) => Number(right.id) - Number(left.id))[0];
  if (newest === undefined) return undefined;
  const { id, digest } = newest;
  const runId = (newest.workflow_run as Record<string, unknown>).id;
  if (
    typeof id !== 'number' ||
    typeof runId !== 'number' ||
    typeof digest !== 'string' ||
    !SHA256_DIGEST.test(digest)
  ) {
    throw new Error(
      `Artifact ${name}: expected a numeric id and run id and a sha256:<64 lowercase hex> digest | received id ${String(id)}, run ${String(runId)}, digest ${String(digest)}`
    );
  }
  return { id, digest, runId };
}

export interface RestoreFuzzCorpusOptions {
  readonly repository: string;
  readonly target: string;
  /** cargo-fuzz's `corpus` directory; the inputs land in `<corpusRoot>/<target>`. */
  readonly corpusRoot: string;
  readonly scratchRoot?: string;
  readonly retry?: GitHubRetry;
  readonly run?: BoundedRunner;
  readonly log?: (message: string) => void;
}

/**
 * Restore the target's last corpus and return how many inputs it holds. No artifact means a cold
 * start and returns 0. A failed read throws instead: the job uploads what it has at the end, so
 * starting cold after an outage would replace the kept corpus with a few minutes' worth.
 * @example await restoreFuzzCorpus({ repository, target: 'validate', corpusRoot });
 */
export async function restoreFuzzCorpus(options: RestoreFuzzCorpusOptions): Promise<number> {
  const { repository, target } = options;
  const run = options.run ?? runBounded;
  const log = options.log ?? console.log;
  const name = fuzzArtifactName(target);
  const scratch = mkdtempSync(join(options.scratchRoot ?? tmpdir(), 'fuzz-corpus-'));
  try {
    const archive = join(scratch, 'artifact.zip');
    const retry = options.retry ?? new GitHubRetry(ARTIFACT_DOWNLOAD_RETRY_POLICY);
    const artifact = await retry.anyFailure(
      `Corpus ${name}`,
      async () => {
        const path = `repos/${repository}/actions/artifacts?name=${name}&per_page=100`;
        const result = await run(['gh', 'api', path], { timeoutMs: METADATA_TIMEOUT_MS });
        if (result.timedOut || result.exitCode !== 0) {
          throw new Error(
            `GET ${path}: expected gh exit 0 within ${METADATA_TIMEOUT_MS} ms | received ${result.timedOut ? 'a timeout' : `exit ${result.exitCode}`}`
          );
        }
        const selected = selectCorpusArtifact(JSON.parse(result.stdout), name);
        if (selected !== undefined) {
          await fetchArtifactZip({
            repository,
            artifactId: selected.id,
            digest: selected.digest,
            archive,
            run,
          });
        }
        return selected;
      },
      log
    );
    if (artifact === undefined) {
      log(`No ${name} artifact from main; starting from an empty corpus`);
      return 0;
    }
    const reader = await openZipArchive(archive);
    assertSafeZipEntries(reader.entries);
    const extracted = join(scratch, 'extract');
    mkdirSync(extracted);
    await reader.extract(extracted);
    // The artifact also holds `artifacts/<target>`, the crashing inputs of that run. They stay
    // out: only what libFuzzer kept as corpus is a seed.
    const inputs = join(extracted, 'corpus', target);
    if (!existsSync(inputs)) {
      log(`Run ${artifact.runId} uploaded no corpus for ${target}; starting from an empty corpus`);
      return 0;
    }
    cpSync(inputs, join(options.corpusRoot, target), { recursive: true });
    const count = readdirSync(inputs).length;
    log(`Restored ${count} inputs for ${target} from run ${artifact.runId}`);
    return count;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  const repository = process.env.GITHUB_REPOSITORY ?? '';
  const target = process.env.FUZZ_TARGET ?? '';
  const corpusRoot = process.env.CORPUS_ROOT ?? '';
  if (!isGitHubRepository(repository))
    throw new Error(`GITHUB_REPOSITORY: expected owner/repo | received ${repository}`);
  if (!/^[a-z][a-z0-9_]*$/.test(target))
    throw new Error(`FUZZ_TARGET: expected a fuzz target name | received ${target}`);
  if (corpusRoot === '') throw new Error('CORPUS_ROOT: expected a directory | received empty');
  await restoreFuzzCorpus({
    repository,
    target,
    corpusRoot,
    scratchRoot: process.env.RUNNER_TEMP,
  });
}

if (import.meta.main) await main();
