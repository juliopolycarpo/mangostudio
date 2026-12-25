#!/usr/bin/env bun
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import {
  parseCanaryApprovalSelection,
  prepareCanaryApproval,
} from '../lib/canary-approval-preparation';
import {
  createCanaryApprovalServices,
  describeApprovalRefusal,
} from '../lib/canary-approval-services';
import { requiredEnv } from '../lib/runner';

/** Recover the original approval of a version, or qualify the frozen CI run and approve it. It performs no audits or publication writes. */
async function main(): Promise<void> {
  const output = resolve(requiredEnv('OUTPUT_DIR'));
  if (/[\r\n\0]/.test(output))
    throw new Error('Invalid OUTPUT_DIR: expected plain filesystem path');
  mkdirSync(output, { recursive: true });
  const repository = requiredEnv('REPO');
  const version = requiredEnv('VERSION');
  const revision = requiredEnv('GITHUB_SHA');
  const selectionRaw = process.env.SELECTION_JSON ?? process.env.SOURCE_OUTPUTS_JSON;
  if (!selectionRaw)
    throw new Error(
      'Missing SELECTION_JSON or SOURCE_OUTPUTS_JSON: expected frozen source job outputs'
    );
  const source = parseCanaryApprovalSelection(selectionRaw, repository, version, revision);
  const scratch = mkdtempSync(join(tmpdir(), 'canary-approval-'));
  try {
    const prepared = await prepareCanaryApproval(
      {
        source,
        version,
        executionRevision: revision,
        producerAttempt: Number(requiredEnv('GITHUB_RUN_ATTEMPT')),
        expectedApprovalSha256: process.env.EXPECTED_APPROVAL_SHA256 || undefined,
      },
      createCanaryApprovalServices(repository, scratch)
    );
    const metadata = writeApproval(prepared, output);
    console.log(
      JSON.stringify({ source, currentExecutionRevision: revision, ...metadata }, null, 2)
    );
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

type PreparedApproval = Awaited<ReturnType<typeof prepareCanaryApproval>>;

/** Write the files and step outputs the later steps of `canary.yml` read; return what to log. */
function writeApproval(prepared: PreparedApproval, output: string) {
  const generatedDir = join(output, 'assets');
  mkdirSync(generatedDir, { recursive: true });
  for (const [name, bytes] of prepared.generated) writeFileSync(join(generatedDir, name), bytes);
  writeFileSync(join(output, 'promotion.json'), prepared.promotionRaw);
  writeFileSync(join(output, 'distribution-manifest.json'), prepared.acquisition.manifestRaw);
  writeFileSync(join(output, 'promotion-checksums.tar.gz'), prepared.acquisition.checksumsBundle);
  writeFileSync(join(output, 'approval.tar.gz'), prepared.approvalPayload);
  writeFileSync(join(output, 'expected-release.json'), prepared.expectedRaw);
  const outputs = [
    `qualification_json=${JSON.stringify({ current: prepared.currentQualification, original: prepared.originalQualification })}`,
    `approval_origin=${prepared.acquisition.origin}`,
    `approval_payload_sha256=${prepared.payloadSha256}`,
    `approval_artifact_name=${prepared.artifactName}`,
    `expected_release_sha256=${prepared.expectedSha256}`,
    `builder_attempt=${prepared.receipt.distribution.checksums.producerAttempt}`,
    `built_at=${prepared.receipt.distribution.builtAt}`,
    `approved_run_id=${prepared.receipt.selectedRun.runId}`,
    `approved_run_attempt=${prepared.receipt.selectedRun.runAttempt}`,
    `approved_run_number=${prepared.receipt.selectedRun.runNumber}`,
    `approved_run_url=${prepared.receipt.selectedRun.runUrl}`,
    `approved_workflow_id=${prepared.receipt.selectedRun.workflowId}`,
    `approved_workflow_path=${prepared.receipt.selectedRun.workflowPath}`,
    `approval_execution_revision=${prepared.receipt.workflowRevision}`,
    `manifest_sha256=${prepared.receipt.manifestSha256}`,
  ];
  for (const scope of ['checksums', 'assets', 'npm'] as const) {
    const item = prepared.receipt.distribution[scope];
    outputs.push(
      `${scope}_id=${item.artifactId}`,
      `${scope}_name=${item.artifactName}`,
      `${scope}_digest=${item.digest}`
    );
  }
  appendFileSync(requiredEnv('GITHUB_OUTPUT'), `${outputs.join('\n')}\n`);
  return {
    origin: prepared.acquisition.origin,
    receipt: prepared.receipt,
    approvalPayloadSha256: prepared.payloadSha256,
    approvalArtifactName: prepared.artifactName,
    expectedReleaseSha256: prepared.expectedSha256,
    approvalPointer: prepared.acquisition.approvalPointer,
    earliestApproval: prepared.acquisition.earliestApproval,
  };
}
if (import.meta.main) {
  try {
    await main();
  } catch (caught) {
    console.error(describeApprovalRefusal(caught));
    process.exitCode = 1;
  }
}
