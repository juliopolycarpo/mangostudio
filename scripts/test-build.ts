#!/usr/bin/env bun

/**
 * Binary smoke test script.
 *
 * Behaviour:
 *   1. Builds the standalone bundle for the requested platform
 *      (skipped if SKIP_BUILD=1).
 *   2. Validates that the artifact layout is correct.
 *   3. If the binary can run on the current host, starts it and asserts
 *      that core HTTP endpoints respond correctly.
 *
 * Environment variables:
 *   PLATFORM      - Target platform (for example linux-x64). Required.
 *   SKIP_BUILD    - Set to 1 to verify a manifest-backed prebuilt target.
 *   SOURCE_SHA    - Expected source commit when SKIP_BUILD=1.
 *   DISTRIBUTION_CHANNEL - Expected artifact channel when SKIP_BUILD=1.
 *   DISTRIBUTION_MANIFEST_PATH - Optional manifest override for tests.
 *   API_PORT      - Port for the smoke server (default: 13001).
 */

import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir, uptime } from 'node:os';
import { join } from 'node:path';

// A workspace import: it resolves through node_modules. CI runs the bundle that
// scripts/release/bundle-binary-smoke.ts builds from an installed checkout, so the
// `--no-install` job never resolves it.
import { startFakeChatGptServer } from '@mangostudio/api/test-support/chatgpt/fake-server';

import { extractTarArchive } from './lib/archive';
import { smokeBinaryApplication } from './lib/binary-application-smoke';
import { probeIsolatedRuntime } from './lib/binary-runtime-smoke';
import { SmokeHub } from './lib/binary-smoke-hub';
import { artifactSmokeEnvironment, canExecuteArtifact } from './lib/binary-smoke-process';
import { awaitStartToken, startTokenProblem } from './lib/binary-smoke-start-token';
import { checkGracefulStop, probeLoopbackPort, runBoundedCommand } from './lib/binary-smoke-stop';
import { ROOT_DIR } from './lib/config';
import { collectContentEncodingProblems } from './lib/content-encoding-smoke';
import {
  DISTRIBUTION_MANIFEST_FILE,
  readDistributionManifest,
  validateDistributionManifest,
} from './lib/distribution-manifest';
import { captureCommand } from './lib/exec';
import { findModuleResolutionFailure } from './lib/module-resolution';
import { bindDescendantsToRunner } from './lib/process-tree';
import {
  type BinaryTarget,
  filterBinaryTargets,
  releaseArchiveFileName,
  releaseRawHubBinaryFileName,
  releaseRawRuntimeBinaryFileName,
  runtimeBinaryName,
} from './lib/release-targets';
import { resolveReleaseVersion } from './lib/release-version';
import type { RuntimeHandshakeProbe } from './lib/runtime-handshake';
import { sha256OfFile } from './lib/script-guards';
import { waitForServerReady } from './lib/wait-for-health';
import { findChecksum } from './release/verify-checksum';

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

const OUT_DIR = join(ROOT_DIR, '.mango', 'out');
const REQUESTED_PLATFORM = process.env.PLATFORM;
const SKIP_BUILD = process.env.SKIP_BUILD === '1';
const PORT = parseInt(process.env.API_PORT ?? '13001', 10);
const RELEASE_ASSETS_DIR = join(ROOT_DIR, 'release-assets');
const DISTRIBUTION_MANIFEST_PATH =
  process.env.DISTRIBUTION_MANIFEST_PATH?.trim() || join(ROOT_DIR, DISTRIBUTION_MANIFEST_FILE);
const CHATGPT_CALLBACK_PORT = 1455;
// Resolve via the canonical helper so the archive name we expect matches the one
// archive-assets.ts produces (same VERSION override + semver validation).
const VERSION = resolveReleaseVersion({ rootDir: ROOT_DIR });

const PLATFORM = resolvePlatform(REQUESTED_PLATFORM);

const BINARY_NAME = PLATFORM.name;
const RUNTIME_BINARY_NAME = runtimeBinaryName(PLATFORM.name);
const CAN_EXECUTE = canExecuteArtifact(PLATFORM.arch);
const PLATFORM_DIR = join(OUT_DIR, PLATFORM.arch);
const BINARY_PATH = join(PLATFORM_DIR, BINARY_NAME);
const RUNTIME_BINARY_PATH = join(PLATFORM_DIR, RUNTIME_BINARY_NAME);
const ARCHIVE_PATH = join(RELEASE_ASSETS_DIR, releaseArchiveFileName(VERSION, PLATFORM));
const RAW_HUB_ASSET_NAME = releaseRawHubBinaryFileName(VERSION, PLATFORM);
const RAW_RUNTIME_ASSET_NAME = releaseRawRuntimeBinaryFileName(VERSION, PLATFORM);
const RAW_HUB_ASSET_PATH = join(RELEASE_ASSETS_DIR, RAW_HUB_ASSET_NAME);
const RAW_RUNTIME_ASSET_PATH = join(RELEASE_ASSETS_DIR, RAW_RUNTIME_ASSET_NAME);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function pass(msg: string): void {
  console.log(`  ✅ ${msg}`);
}

/** A smoke assertion's verdict, as opposed to an error nobody expected. */
class SmokeFailure extends Error {}

function fail(msg: string): never {
  // Print the verdict now: the unwind below awaits the hub's exit, and a step
  // deadline that fires during a wedged cleanup would otherwise lose it.
  console.error(`  ❌ ${msg}`);
  // Unwind foreground smoke cleanup before the CLI boundary exits. Calling
  // process.exit here bypasses finally and can leave the hub listening.
  throw new SmokeFailure(msg);
}

/**
 * Renders an unexpected error that reached the CLI boundary. It keeps its
 * stack, the only thing saying which smoke stage threw; verdicts never get
 * here because `fail()` already printed them.
 *
 * @example describeFailure(new Error('spawn EACCES')) // 'Error: spawn EACCES\n    at smokeTest …'
 */
function describeFailure(caught: unknown): string {
  if (caught instanceof Error) return caught.stack ?? caught.message;
  return String(caught);
}

function resolvePlatform(platform: string | undefined): BinaryTarget {
  if (platform) {
    const [target] = filterBinaryTargets(platform);
    if (target) return target;
  }

  const supported = filterBinaryTargets()
    .map((target) => target.arch)
    .join(', ');
  console.error(`❌ PLATFORM must be one of: ${supported}`);
  console.error(
    '   Set it via environment variable: PLATFORM=linux-x64 bun run scripts/test-build.ts'
  );
  process.exit(1);
}

async function run(cmd: string[], cwd?: string, env?: Record<string, string>): Promise<void> {
  const {
    stdout: out,
    stderr: err,
    exitCode: code,
  } = await captureCommand(cmd, {
    cwd: cwd ?? ROOT_DIR,
    env,
  });

  if (code !== 0) {
    if (out.trim()) console.error(out.trim());
    if (err.trim()) console.error(err.trim());
    fail(`Command failed (exit ${code}): ${cmd.join(' ')}`);
  }

  if (out.trim()) console.log(out.trim());
}

function makeTempDir(): string {
  return mkdtempSync(join(tmpdir(), 'mangostudio-smoke-'));
}

function removeTempDir(path: string): void {
  rmSync(path, { force: true, recursive: true });
}

// ---------------------------------------------------------------------------
// Build steps
// ---------------------------------------------------------------------------

async function buildBinary(): Promise<void> {
  console.log(`\n🔨 Building binary for ${PLATFORM.arch}...`);
  await run(['bun', 'run', 'build:binary', '--platform', PLATFORM.arch]);
  pass(`Binary built: ${BINARY_PATH}`);
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

function validateLayout(): void {
  console.log('\n📁 Validating artifact layout...');

  if (!existsSync(BINARY_PATH)) fail(`Missing binary: ${BINARY_PATH}`);
  pass(`Binary exists: ${BINARY_NAME}`);

  // The hub resolves the runtime as a sibling of its own executable, so a
  // release that ships one without the other cannot start stdio environments.
  if (!existsSync(RUNTIME_BINARY_PATH)) fail(`Missing runtime binary: ${RUNTIME_BINARY_PATH}`);
  pass(`Runtime binary exists: ${RUNTIME_BINARY_NAME}`);
}

function validatePrebuiltDistribution(): void {
  const sourceSha = process.env.SOURCE_SHA?.trim();
  const channel = process.env.DISTRIBUTION_CHANNEL?.trim();
  if (!sourceSha) fail('SOURCE_SHA is required when SKIP_BUILD=1.');
  if (!channel) fail('DISTRIBUTION_CHANNEL is required when SKIP_BUILD=1.');

  try {
    const manifest = readDistributionManifest(DISTRIBUTION_MANIFEST_PATH);
    validateDistributionManifest(manifest, {
      rootDir: ROOT_DIR,
      sourceSha,
      packageVersion: VERSION,
      channel,
      target: PLATFORM.arch,
      // The prebuilt consumer materializes `.mango/out/<target>` from the archive.
      expect: 'downloaded',
    });
    pass(`Prebuilt distribution verified for ${PLATFORM.arch}`);
  } catch (caught) {
    fail(caught instanceof Error ? caught.message : String(caught));
  }
}

// ---------------------------------------------------------------------------
// Release archive smoke test
// ---------------------------------------------------------------------------

async function archiveAssets(): Promise<void> {
  if (PLATFORM.arch !== 'linux-x64') {
    console.log('\n📦 Release archive smoke skipped for non-linux-x64 platform.');
    return;
  }

  console.log('\n📦 Archiving release assets...');
  await run(['bun', './scripts/release/archive-assets.ts', '--platform', PLATFORM.arch]);
  pass(`Release archive created: ${ARCHIVE_PATH}`);
}

async function validateReleaseArchive(): Promise<void> {
  if (PLATFORM.arch !== 'linux-x64') return;

  console.log('\n📦 Validating release archive layout...');
  const extractDir = makeTempDir();

  try {
    await extractTarArchive(ARCHIVE_PATH, extractDir);
    validateExtractedArchive(extractDir);
  } finally {
    removeTempDir(extractDir);
  }

  validateRawReleaseAssets();
}

function validateRawReleaseAssets(): void {
  console.log('\n📦 Validating raw release binaries...');
  const checksumsPath = join(RELEASE_ASSETS_DIR, 'SHA256SUMS');
  if (!existsSync(checksumsPath)) fail('SHA256SUMS is missing from release-assets/');

  // Target distribution bundles ship archive + SHA256SUMS only. Under SKIP_BUILD,
  // prove the published raw checksums match the binaries extracted from that
  // archive instead of requiring duplicate uncompressed uploads in every target
  // artifact. Local/rebuild smoke still requires the real release-assets copies.
  const hubPath = existsSync(RAW_HUB_ASSET_PATH) ? RAW_HUB_ASSET_PATH : BINARY_PATH;
  const runtimePath = existsSync(RAW_RUNTIME_ASSET_PATH)
    ? RAW_RUNTIME_ASSET_PATH
    : RUNTIME_BINARY_PATH;

  if (!SKIP_BUILD) {
    if (!existsSync(RAW_HUB_ASSET_PATH)) fail(`Raw hub asset missing: ${RAW_HUB_ASSET_NAME}`);
    if (!existsSync(RAW_RUNTIME_ASSET_PATH)) {
      fail(`Raw runtime asset missing: ${RAW_RUNTIME_ASSET_NAME}`);
    }
  } else if (!existsSync(hubPath) || !existsSync(runtimePath)) {
    fail('Materialized hub/runtime binaries missing for raw checksum verification');
  }

  const manifest = readFileSync(checksumsPath, 'utf8');
  for (const [name, path] of [
    [RAW_HUB_ASSET_NAME, hubPath],
    [RAW_RUNTIME_ASSET_NAME, runtimePath],
  ] as const) {
    const expected = findChecksum(manifest, name);
    const actual = sha256OfFile(path);
    if (actual !== expected) fail(`Checksum mismatch for ${name}`);
  }
  pass(`Raw hub and runtime assets verify against SHA256SUMS`);
}

function validateExtractedArchive(extractDir: string): void {
  if (existsSync(join(extractDir, PLATFORM.arch)))
    fail('Archive contains nested platform directory');
  if (!existsSync(join(extractDir, BINARY_NAME))) fail(`Archive is missing ${BINARY_NAME}`);
  if (!existsSync(join(extractDir, RUNTIME_BINARY_NAME)))
    fail(`Archive is missing ${RUNTIME_BINARY_NAME}`);
  if (!existsSync(join(extractDir, 'README.md'))) fail('Archive is missing README.md');

  for (const name of [BINARY_NAME, RUNTIME_BINARY_NAME]) {
    const mode = statSync(join(extractDir, name)).mode;
    if ((mode & 0o111) === 0) fail(`${name} is not executable in archive`);
  }
  pass('Archive has flat root with executable binaries and README.md');
}

async function smokeLocalInstaller(): Promise<void> {
  if (PLATFORM.arch !== 'linux-x64' || process.platform !== 'linux') {
    console.log('\n📦 Local installer smoke skipped for this host/platform.');
    return;
  }

  console.log('\n📦 Installing release archive with install.sh --local...');
  const tempHome = makeTempDir();

  try {
    await run(['bash', 'scripts/install/install.sh', '--local', ARCHIVE_PATH], ROOT_DIR, {
      HOME: tempHome,
      MANGOSTUDIO_VERSION: VERSION,
    });
    await validateInstalledBinary(tempHome);
  } finally {
    removeTempDir(tempHome);
  }
}

async function validateInstalledBinary(tempHome: string): Promise<void> {
  const installed = join(tempHome, '.local', 'bin', 'mangostudio');
  if (!existsSync(installed)) fail(`Installer did not create ${installed}`);
  await run([installed, '--version'], ROOT_DIR, { HOME: tempHome });
  pass('install.sh --local created a runnable user binary');

  const installedRuntime = join(tempHome, '.mango', 'dist', VERSION, RUNTIME_BINARY_NAME);
  if (!existsSync(installedRuntime)) fail(`Installer did not place ${installedRuntime}`);
  pass('install.sh --local placed the runtime binary beside the hub binary');
}

/**
 * Runs a runtime binary the way the hub does: one NDJSON handshake over its
 * pipes. A binary that only answers `--version` can still be unable to serve.
 */
async function smokeRuntimeBinary(binaryPath: string = RUNTIME_BINARY_PATH): Promise<void> {
  const label = binaryPath === RUNTIME_BINARY_PATH ? RUNTIME_BINARY_NAME : binaryPath;
  console.log(`\n🔌 Running runtime binary smoke (${label})...`);

  const {
    version: versionOut,
    versionExit,
    probe,
  } = await probeIsolatedRuntime(binaryPath, ROOT_DIR);
  if (versionExit !== 0) fail(`${label} --version exited ${versionExit}`);
  if (versionOut !== VERSION) {
    fail(`${label} reported ${versionOut}, expected ${VERSION}`);
  }
  pass(`${label} --version → ${VERSION}`);

  // `=== null`, not falsy: a child whose first record is a bare newline greets
  // with an empty line, and that belongs in the JSON check below with a real
  // message, not in the failure report with a `null` cause.
  if (probe.hello === null) reportFailedHandshake(label, probe);

  // Guarded on the success path too: a runtime can greet and still have failed
  // to resolve a chunk it needs later, and that is worth failing the smoke.
  assertNoModuleResolutionFailures(probe.stderr, `${label} stderr`);

  const hello = probe.hello;
  // The peer's release and its capability object, which is where the runtime
  // announces its manifest.
  let frame: { type?: string; peer?: { version?: string }; capabilities?: { platform?: string } };
  try {
    frame = JSON.parse(hello) as typeof frame;
  } catch {
    fail(`${label} --stdio wrote a non-JSON line to stdout: ${hello}`);
  }
  if (frame.type !== 'hello') fail(`Expected a hello frame, got: ${hello}`);
  if (frame.peer?.version !== VERSION) {
    fail(`Handshake reported runtime ${frame.peer?.version}, expected ${VERSION}`);
  }
  if (!frame.capabilities?.platform) fail('Handshake carried no capability manifest');
  // The elapsed time rides along on the green path on purpose: the budget above
  // it was argued about three times with no measurement of what a passing
  // handshake actually costs on each runner. The budget is printed with it —
  // "6288ms" only says whether there is headroom once you know what of.
  pass(
    `${label} --stdio handshakes with a v${VERSION} manifest in ${probe.elapsedMs}ms of ${probe.budgetMs}ms`
  );
}

/**
 * Prints everything the probe collected, then fails the smoke.
 *
 * Two undiagnosable Windows flakes came from a single-line report, so the
 * partial frame, the exit status and the child's stderr all reach the log
 * before `fail()` ends the smoke. Details lead and the verdict lands
 * last, which is where a CI log gets read from; the module-resolution assert
 * runs just before it so a pattern hit becomes the final, more specific ❌.
 * The cause is on the header line too, because that assert is a `never` and
 * would otherwise be the only thing printed on the likeliest crash of all.
 */
function reportFailedHandshake(label: string, probe: RuntimeHandshakeProbe): never {
  console.error(`  🔎 ${label} --stdio ${probe.failure}`);
  // The half of the measurement the green line already carries. On the `eof`
  // paths the failure text has no timing at all, so a runtime that died at
  // 400ms and one that died at 55s read identically without this.
  console.error(`     waited ${probe.elapsedMs}ms of a ${probe.budgetMs}ms budget`);
  if (probe.partial) console.error(`     partial stdout (no newline): ${probe.partial}`);
  if (probe.exitCode !== null) console.error(`     exit code: ${probe.exitCode}`);
  if (probe.signal) console.error(`     signal: ${probe.signal}`);
  console.error('     --- runtime stderr ---');
  console.error(probe.stderr.trim() || '     (empty)');
  console.error('     --- end runtime stderr ---');

  assertNoModuleResolutionFailures(probe.stderr, `${label} stderr`);
  fail(`${label} --stdio ${probe.failure}`);
}

// ---------------------------------------------------------------------------
// Runtime smoke test
// ---------------------------------------------------------------------------

function assertNoModuleResolutionFailures(text: string, label: string): void {
  const pattern = findModuleResolutionFailure(text);
  if (pattern) fail(`${label} contains forbidden module-resolution pattern: ${pattern}`);
}

function buildSessionCookieHeader(response: Response): string {
  const setCookies =
    typeof response.headers.getSetCookie === 'function'
      ? response.headers.getSetCookie()
      : [response.headers.get('set-cookie')].filter((value): value is string => Boolean(value));

  if (setCookies.length === 0) {
    fail('Auth sign-up did not return a session cookie');
  }

  return setCookies.map((cookie) => cookie.split(';')[0]).join('; ');
}

/**
 * The deprecation, as the shipped binary enforces it.
 *
 * This replaces a smoke that existed to prove a vendored Node SDK tree resolved
 * from inside the compiled executable. That tree is gone, and what is worth
 * asserting now is the rule that replaced it: the endpoint refuses a new Cursor
 * connector regardless of what any picker rendered. Server stderr is still
 * checked for module-resolution failures, because a compiled binary is exactly
 * where those surface.
 */
async function smokeDeprecatedCursorConnector(
  port: number,
  sessionCookie: string,
  serverStderr: string
): Promise<void> {
  const response = await fetch(`http://127.0.0.1:${port}/api/settings/connectors`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Cookie: sessionCookie,
    },
    body: JSON.stringify({
      name: 'smoke-cursor-connector',
      apiKey: 'smoke-invalid-cursor-key',
      source: 'config-file',
      provider: 'cursor',
    }),
  });

  const body = await response.text();
  assertNoModuleResolutionFailures(body, 'Cursor connector response body');
  assertNoModuleResolutionFailures(serverStderr, 'Server stderr');

  if (response.status !== 410) {
    fail(
      `POST /api/settings/connectors (cursor) returned ${response.status}; expected 410 for a deprecated provider. Body: ${body}`
    );
  }

  let payload: { error?: string };
  try {
    payload = JSON.parse(body) as { error?: string };
  } catch {
    fail(`Cursor connector refusal is not JSON: ${body}`);
  }
  if (!payload.error?.trim()) {
    fail('Cursor connector refusal is missing a user-facing error message');
  }

  pass('POST /api/settings/connectors (cursor) → 410 (deprecated provider)');
}

async function smokeChatGptConnector(port: number, sessionCookie: string): Promise<void> {
  const startResponse = await fetch(
    `http://127.0.0.1:${port}/api/settings/connectors/chatgpt/oauth/start`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: sessionCookie,
      },
      body: JSON.stringify({ name: 'smoke-chatgpt-connector' }),
    }
  );
  if (!startResponse.ok) {
    fail(`ChatGPT OAuth start failed with ${startResponse.status}: ${await startResponse.text()}`);
  }
  const started = (await startResponse.json()) as { sessionId: string; authorizeUrl: string };

  const callbackResponse = await fetch(started.authorizeUrl);
  if (!callbackResponse.ok) {
    fail(`ChatGPT OAuth callback failed with ${callbackResponse.status}`);
  }

  const status = await waitForChatGptOAuthStatus(port, sessionCookie, started.sessionId);
  if (status.status !== 'completed' || !status.connectorId) {
    fail(`ChatGPT OAuth did not complete: ${JSON.stringify(status)}`);
  }

  const connectorsResponse = await fetch(`http://127.0.0.1:${port}/api/settings/connectors`, {
    headers: { Cookie: sessionCookie },
  });
  if (!connectorsResponse.ok) {
    fail(`GET /api/settings/connectors failed with ${connectorsResponse.status}`);
  }
  const connectors = (await connectorsResponse.json()) as {
    connectors?: Array<{ id?: string; provider?: string; needsReauth?: boolean }>;
  };
  const connector = connectors.connectors?.find((item) => item.id === status.connectorId);
  if (connector?.provider !== 'chatgpt' || connector.needsReauth) {
    fail(`ChatGPT connector status is not healthy: ${JSON.stringify(connector)}`);
  }

  const modelsResponse = await fetch(`http://127.0.0.1:${port}/api/settings/models`, {
    headers: { Cookie: sessionCookie },
  });
  if (!modelsResponse.ok) {
    fail(`GET /api/settings/models failed with ${modelsResponse.status}`);
  }
  const models = (await modelsResponse.json()) as {
    allModels?: Array<{ provider?: string; modelId?: string }>;
  };
  const hasChatGptModel = models.allModels?.some(
    (model) => model.provider === 'chatgpt' && model.modelId === 'gpt-5.5'
  );
  if (!hasChatGptModel) {
    fail(`ChatGPT model catalog did not include gpt-5.5: ${JSON.stringify(models)}`);
  }

  pass('ChatGPT OAuth connector smoke completed and listed models');
}

async function waitForChatGptOAuthStatus(
  port: number,
  sessionCookie: string,
  sessionId: string
): Promise<{ status: string; connectorId?: string; error?: string }> {
  const deadline = Date.now() + 5_000;
  let lastStatus: { status: string; connectorId?: string; error?: string } = { status: 'pending' };
  while (Date.now() < deadline) {
    const response = await fetch(
      `http://127.0.0.1:${port}/api/settings/connectors/chatgpt/oauth/${sessionId}/status`,
      {
        headers: { Cookie: sessionCookie },
        signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())),
      }
    ).catch((error: unknown) => {
      if (error instanceof Error && error.name === 'TimeoutError') return null;
      throw error;
    });
    if (!response) return lastStatus;
    if (!response.ok) fail(`ChatGPT OAuth status failed with ${response.status}`);
    lastStatus = (await response.json()) as typeof lastStatus;
    if (lastStatus.status !== 'pending') return lastStatus;
    await Bun.sleep(100);
  }
  return lastStatus;
}

function canBindChatGptCallbackPort(): boolean {
  let server: ReturnType<typeof Bun.serve> | null = null;
  try {
    server = Bun.serve({
      hostname: '127.0.0.1',
      port: CHATGPT_CALLBACK_PORT,
      fetch: () => new Response('ok'),
    });
    return true;
  } catch {
    return false;
  } finally {
    // Forced stop closes the probe immediately; this synchronous availability check owns no requests.
    void server?.stop(true);
  }
}

/**
 * The compressed representations, as the compiled binary puts them on the wire.
 *
 * Every `fetch` above negotiates and decodes transparently, so none of them can tell a
 * binary that serves precompressed copies from one that serves only identity, or one that
 * serves a corrupt copy. This asks the shell and one hashed script and stylesheet for gzip,
 * Brotli, identity, and a refusal of every coding through a client that decodes nothing.
 * Only the compiled binary embeds the copies; unit fixtures serve them from disk.
 */
async function smokeContentEncodings(port: number): Promise<void> {
  const { paths, problems } = await collectContentEncodingProblems(`http://127.0.0.1:${port}`);
  if (problems.length > 0) {
    for (const problem of problems) console.error(`     ${problem}`);
    fail(`Content-encoding negotiation: ${problems.length} problem(s), listed above`);
  }
  pass(`gzip, br and identity are served raw and agree on ${paths.join(', ')}`);
}

/**
 * The compiled hub must record its own `startToken`, which the CLI compares before it signals a
 * pid. On Windows the token comes from `bun:ffi` inside the compiled binary, and a failed load
 * leaves the field out without any other symptom, so this is the only place that sees it.
 */
async function smokeStartToken(
  home: string,
  spawnedAtMs: number,
  hubStderr: () => string
): Promise<void> {
  const statePath = join(home, '.mango', 'run', 'server.json');
  const token = await awaitStartToken({
    readStateText: () => {
      try {
        return Promise.resolve(readFileSync(statePath, 'utf8'));
      } catch {
        return Promise.resolve(undefined);
      }
    },
    sleep: (ms) => Bun.sleep(ms),
    now: Date.now,
    budgetMs: 10_000,
    intervalMs: 100,
  });
  const problem = startTokenProblem(
    token,
    { platform: process.platform, nowMs: Date.now(), uptimeSeconds: uptime() },
    { spawnedAtMs, toleranceMs: 5_000 }
  );
  if (problem) {
    const stderr = hubStderr().trim();
    fail(`${problem} (${statePath})${stderr ? `\n     hub stderr: ${stderr.slice(-500)}` : ''}`);
  }
  pass("state file carries a startToken that decodes to this hub's start time");
}

/**
 * `mangostudio stop` against the compiled hub this smoke started, in the same MANGO_HOME. On
 * Windows the CLI asks the hub to stop itself over loopback and falls back to `TerminateProcess`;
 * only the real binary can show which path ran. A fallback still exits 0, so this reads the
 * notice, the hub's exit code, the state file and the port. The caller's `finally` still stops
 * what the smoke started if any of it fails, and `stop` reads only this home's state file.
 */
async function smokeGracefulStop(options: {
  hub: SmokeHub;
  binaryPath: string;
  home: string;
  env: Record<string, string>;
}): Promise<void> {
  console.log('\n🛑 Running graceful stop smoke...');
  const stopBudgetMs = 30_000;
  const statePath = join(options.home, '.mango', 'run', 'server.json');
  const problems = await checkGracefulStop(
    {
      runStop: () =>
        runBoundedCommand([options.binaryPath, 'stop'], {
          cwd: options.home,
          env: options.env,
          budgetMs: stopBudgetMs,
        }),
      awaitHubExit: (budgetMs) => options.hub.awaitExit(budgetMs),
      stateFileExists: () => existsSync(statePath),
      probePort: () => probeLoopbackPort(PORT, 2_000),
    },
    { hubExitBudgetMs: 10_000, stopBudgetMs, port: PORT }
  );
  if (problems.length > 0) {
    for (const problem of problems) console.error(`     ${problem}`);
    const stderr = options.hub.errorText().trim();
    if (stderr) console.error(`     hub stderr: ${stderr.slice(-500)}`);
    fail(`Graceful stop: ${problems.length} problem(s), listed above`);
  }
  pass(
    'mangostudio stop → graceful (no hard-kill notice), hub exit 0, server.json gone, port free'
  );
}

async function smokeTest(): Promise<void> {
  console.log(`\n🚀 Starting binary on port ${PORT}...`);

  const tmpHome = makeTempDir();
  let fakeChatGpt: ReturnType<typeof startFakeChatGptServer> | null = null;
  let hub: SmokeHub | undefined;
  const runtimePath = join(tmpHome, RUNTIME_BINARY_NAME);
  const binaryPath = join(tmpHome, BINARY_NAME);

  try {
    const dbPath = join(tmpHome, 'smoke.sqlite');
    const authBaseUrl = `http://127.0.0.1:${PORT}`;
    const chatGptSmokeEnabled = canBindChatGptCallbackPort();
    fakeChatGpt = chatGptSmokeEnabled ? startFakeChatGptServer() : null;

    copyFileSync(BINARY_PATH, binaryPath);
    // Some isolated cleanup fixtures deliberately omit the runtime; layout validation in main
    // rejects that case before the production smoke starts.
    if (existsSync(RUNTIME_BINARY_PATH)) copyFileSync(RUNTIME_BINARY_PATH, runtimePath);
    await bindDescendantsToRunner();
    // One environment for the hub and for the `stop` run against it, so both resolve the same
    // MANGO_HOME and therefore the same state file.
    const hubEnv: Record<string, string> = {
      ...artifactSmokeEnvironment(process.env, tmpHome, ROOT_DIR),
      DATABASE_PATH: dbPath,
      API_HOST: '127.0.0.1',
      API_PORT: String(PORT),
      BETTER_AUTH_URL: authBaseUrl,
      ...(fakeChatGpt
        ? {
            MANGO_CHATGPT_AUTH_BASE_URL: fakeChatGpt.authBaseUrl,
            MANGO_CHATGPT_BASE_URL: fakeChatGpt.apiBaseUrl,
            MANGO_SECRET_STORE_UNSAFE_FILE_FALLBACK_DIR: join(tmpHome, 'secret-store'),
          }
        : {}),
      // Required since the auth-secret startup guard landed; a 32+ char
      // random value satisfies the runtime check without exposing a real key.
      BETTER_AUTH_SECRET: 'smoke-test-secret-at-least-32-characters-long',
    };
    let hubExited: Promise<number> = Promise.resolve(-1);
    let hubSignal: () => string | number | null = () => null;
    hub = new SmokeHub({
      spawn: () => {
        // The binary is a CLI; bare invocation prints help, so start the server
        // explicitly in the foreground (API_PORT is honored by `serve`).
        const child = Bun.spawn({
          cmd: [binaryPath, 'serve'],
          cwd: tmpHome,
          detached: process.platform !== 'win32',
          env: hubEnv,
          stdout: 'ignore',
          stderr: 'pipe',
        });
        hubExited = child.exited;
        hubSignal = () => child.signalCode;
        return child;
      },
      ready: async () => {
        console.log('   Waiting for server to be ready...');
        // A hub that exits before it answers (the port was taken, a bad config) will never
        // answer, and the probe cannot tell it from a slow start: it would poll out its whole
        // budget, longer than the caller's own deadline. The exit ends the wait at once.
        const exitedFirst = new AbortController();
        // The abort reason is the exit itself, so the catch below reports an exit only when
        // the exit ended the wait: a hub that dies just after the budget ran out is still a
        // readiness timeout.
        const hubExit = new Error('hub exited before /api/health answered');
        let exitCode: number | undefined;
        void hubExited.then((code) => {
          exitCode = code;
          exitedFirst.abort(hubExit);
        });
        try {
          await waitForServerReady(`http://127.0.0.1:${PORT}/api/health`, {
            signal: exitedFirst.signal,
          });
        } catch (caught) {
          if (caught !== hubExit) fail(caught instanceof Error ? caught.message : String(caught));
          const stderr = hub?.errorText().trim();
          const how = hubSignal() ? `was killed by ${hubSignal()}` : `exited with code ${exitCode}`;
          fail(
            `hub ${how} before /api/health answered on port ${PORT}${
              stderr ? `\n     hub stderr: ${stderr.slice(-500)}` : ''
            }`
          );
        }
      },
    });
    const spawnedAtMs = Date.now();
    await hub.start();

    console.log('\n🔍 Running HTTP assertions...');

    // /api/health → 200 JSON
    {
      const res = await fetch(`http://127.0.0.1:${PORT}/api/health`);
      if (res.status !== 200) fail(`/api/health returned ${res.status}`);
      const ct = res.headers.get('content-type') ?? '';
      if (!ct.includes('application/json')) fail(`/api/health content-type is not JSON: ${ct}`);
      pass('/api/health → 200 JSON');
    }

    // After the first HTTP assertion, so a hub that is not serving fails there at once instead
    // of after the token budget.
    await smokeStartToken(tmpHome, spawnedAtMs, () => hub?.errorText() ?? '');

    // / → 200 HTML
    {
      const res = await fetch(`http://127.0.0.1:${PORT}/`);
      if (res.status !== 200) fail(`/ returned ${res.status}`);
      const body = await res.text();
      if (!body.includes('<html')) fail(`/ response does not contain <html>`);
      pass('/ → 200 HTML');
    }

    // The shell's ETag must be content-derived, and only this harness can see
    // it: embedded files stat *successfully* with `mtimeMs: 0`, and index.html's
    // byte size is stable across builds (hashed asset names are fixed-length),
    // so a size+mtime validator collapses to the same "<size>-0" constant in
    // every release — an upgraded binary answers 304 to the previous build's
    // shell and returning users keep the old frontend until a hard refresh.
    // Unit fixtures stat real temp files with real mtimes, so they cannot
    // reproduce the constant; the compiled binary is where it exists.
    {
      const res = await fetch(`http://127.0.0.1:${PORT}/`);
      const etag = res.headers.get('etag');
      if (!etag) fail('/ carries no ETag — the shell cannot revalidate after an upgrade');
      if (/-0"$/.test(etag as string))
        fail(`/ ETag ${etag} is stat-derived (mtime 0) — constant across builds`);
      const revalidated = await fetch(`http://127.0.0.1:${PORT}/`, {
        headers: { 'If-None-Match': etag as string },
      });
      if (revalidated.status !== 304)
        fail(`/ with matching If-None-Match returned ${revalidated.status}, expected 304`);
      const upgraded = await fetch(`http://127.0.0.1:${PORT}/`, {
        headers: { 'If-None-Match': '"71f-0"' },
      });
      if (upgraded.status !== 200)
        fail(`/ with a stale validator returned ${upgraded.status}, expected 200`);
      pass('/ shell ETag is content-derived and revalidates correctly');
    }

    await smokeContentEncodings(PORT);

    // /index.html → 200 HTML
    {
      const res = await fetch(`http://127.0.0.1:${PORT}/index.html`);
      if (res.status !== 200) fail(`/index.html returned ${res.status}`);
      pass('/index.html → 200 HTML');
    }

    // /favicon.ico → 200, and not the SPA shell.
    //
    // index.html references four unhashed root assets (favicon, two icons, the
    // manifest) and the binary serves them through routes that used to derive
    // an ETag from `Bun.file().stat().catch(…)`. For an embedded file `stat()`
    // returns `undefined` synchronously rather than a promise, so `.catch` on
    // it is itself a TypeError thrown out of the handler and the binary
    // answered 500 with Bun's own HTML error page. Nothing else in the suite
    // can see that: the unit fixtures point at real temp files, which stat
    // fine, and only this script runs the compiled binary.
    {
      const res = await fetch(`http://127.0.0.1:${PORT}/favicon.ico`);
      if (res.status !== 200)
        fail(`/favicon.ico returned ${res.status} (embedded asset not served)`);
      const ct = res.headers.get('content-type') ?? '';
      if (ct.includes('text/html'))
        fail(`/favicon.ico returned text/html — the SPA fallback answered instead of the asset`);
      if ((await res.arrayBuffer()).byteLength === 0) fail('/favicon.ico returned an empty body');
      pass('/favicon.ico → 200 (embedded unhashed asset)');
    }

    // /assets/fake.js → 404 (must NOT be intercepted by SPA fallback)
    {
      const res = await fetch(`http://127.0.0.1:${PORT}/assets/fake.js`);
      if (res.status !== 404) fail(`/assets/fake.js should return 404, got ${res.status}`);
      pass('/assets/fake.js → 404 (SPA fallback bypassed)');
    }

    // /config.js → 200, and empty by default. This is the seam that lets the
    // published frontend-dist tarball be repointed at another API without a
    // rebuild; inside the binary it must stay empty, because that is what keeps
    // the one-binary premise intact — an empty apiUrl falls through to
    // window.location.origin, which is the origin this binary just served from.
    {
      const res = await fetch(`http://127.0.0.1:${PORT}/config.js`);
      if (res.status !== 200) fail(`/config.js returned ${res.status} (runtime config not served)`);
      const body = await res.text();
      if (!body.includes('__MANGO_CONFIG__')) fail('/config.js does not define __MANGO_CONFIG__');
      if (!/apiUrl:\s*""/.test(body))
        fail('/config.js ships a non-empty apiUrl — the binary must default to same-origin');
      // Deployer-editable, so it must revalidate rather than sit in a cache for
      // a day after someone corrects a wrong URL.
      const cacheControl = res.headers.get('cache-control');
      if (cacheControl !== 'no-cache')
        fail(`/config.js cache-control is "${cacheControl}", expected no-cache`);
      // Revalidation needs a validator, and like the shell it must be
      // content-derived — embedded files stat as mtime 0, so a stat-shaped tag
      // would be constant across builds. Only this harness sees the binary's
      // headers; unit fixtures stat real files.
      const etag = res.headers.get('etag');
      if (!etag) fail('/config.js carries no ETag — no-cache without a validator resends the body');
      if (/-0"$/.test(etag as string))
        fail(`/config.js ETag ${etag} is stat-derived (mtime 0) — constant across builds`);
      const revalidated = await fetch(`http://127.0.0.1:${PORT}/config.js`, {
        headers: { 'If-None-Match': etag as string },
      });
      if (revalidated.status !== 304)
        fail(`/config.js with matching If-None-Match returned ${revalidated.status}, expected 304`);
      pass('/config.js → 200, empty apiUrl, no-cache with a content-derived validator');
    }

    // A root-level file that is not in the embedded manifest → 404, not the
    // shell. The binary's asset set is fixed at compile time, so a request for
    // one that is not there can only be a stale reference — answering it with a
    // 200 text/html document makes the <img> or <link> fail with no server-side
    // error at all. Only this harness runs the compiled binary, so this is the
    // one place the embedded branch's fallback rule is exercised.
    {
      const res = await fetch(`http://127.0.0.1:${PORT}/never-embedded.svg`);
      if (res.status !== 404) fail(`/never-embedded.svg should return 404, got ${res.status}`);
      if (res.headers.get('content-type')?.includes('text/html'))
        fail('/never-embedded.svg returned text/html — the SPA shell answered a missing asset');
      pass('/never-embedded.svg → 404 (missing root asset is not the shell)');
    }

    // ...while a genuine deep link still gets the shell. The pair is the point:
    // the rule above must take root-level *files* away from the fallback without
    // taking client-side routes with them.
    {
      const res = await fetch(`http://127.0.0.1:${PORT}/settings/agents`);
      if (res.status !== 200) fail(`/settings/agents should return 200, got ${res.status}`);
      if (!res.headers.get('content-type')?.includes('text/html'))
        fail('/settings/agents did not return the SPA shell');
      pass('/settings/agents → 200 HTML (SPA deep link still served)');
    }

    // /api/auth/get-session → NOT 404, NOT HTML
    // Verifies that the SPA onError handler does NOT intercept auth GET routes.
    // Better Auth may return text/plain or application/json depending on session
    // state — the key assertion is that the response is NOT the SPA index.html.
    {
      const res = await fetch(`http://127.0.0.1:${PORT}/api/auth/get-session`);
      if (res.status === 404)
        fail('/api/auth/get-session returned 404 — SPA fallback is intercepting auth routes');
      const ct = res.headers.get('content-type') ?? '';
      if (ct.includes('text/html'))
        fail(`/api/auth/get-session returned text/html — SPA fallback is intercepting auth routes`);
      pass('/api/auth/get-session → handled by Better Auth (not intercepted by SPA fallback)');
    }

    // A foreign Origin on sign-up → 403 INVALID_ORIGIN.
    //
    // This is the only place in the repository that can assert it. Better Auth
    // reads its own environment: `skipOriginCheck` defaults to `isTest()`
    // (better-auth/dist/context/create-context.mjs:210, and `isTest()` is
    // `NODE_ENV === 'test' || TEST` in @better-auth/core), so under `bun test`
    // the origin and CSRF checks are simply off and the same request answers
    // 200. An `expect(...).toBe(403)` written there passes nothing; a negative
    // one reads as a vulnerability that is not there. This binary is spawned
    // without NODE_ENV, which is what makes the gate live.
    //
    // `sign-up` mounts `formCsrfMiddleware`, which escalates to
    // `validateOrigin(ctx, forceValidate = true)` as soon as any Origin,
    // Referer or Sec-Fetch-* header is present — so no cookie is needed here.
    // A cookieless request with *no* Origin at all stays 200 by design: it
    // carries no ambient authority, and asserting a rejection for it would
    // encode the wrong model.
    //
    // The code is asserted, not just the status, so an unrelated future guard
    // answering 403 cannot satisfy this.
    {
      const res = await fetch(`${authBaseUrl}/api/auth/sign-up/email`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'https://attacker.example',
        },
        body: JSON.stringify({
          email: `smoke-foreign-origin-${Date.now()}@test.local`,
          password: 'smoke-pass-12345',
          name: 'Foreign Origin',
        }),
      });
      const body = await res.text();
      if (res.status !== 403)
        fail(
          `sign-up from a foreign Origin returned ${res.status}, expected 403 — Better Auth's origin check is not enforcing: ${body}`
        );
      let code: unknown;
      try {
        code = (JSON.parse(body) as { code?: unknown }).code;
      } catch {
        fail(`sign-up from a foreign Origin returned a non-JSON 403 body: ${body}`);
      }
      if (code !== 'INVALID_ORIGIN')
        fail(
          `sign-up from a foreign Origin returned 403 with code ${String(code)}, expected INVALID_ORIGIN — some other guard answered: ${body}`
        );
      pass('POST /api/auth/sign-up/email with a foreign Origin → 403 INVALID_ORIGIN');
    }

    // The connector smokes both need an account. The Cursor one always runs —
    // it asserts a refusal, which needs nothing running behind it.
    //
    // The `Origin` header here is the other half of the check above: the
    // server's own origin is in `cfg.corsOrigins`, so the same middleware that
    // just rejected `attacker.example` has to let this through. Sending it on
    // the sign-up the suite already needs keeps the request count down —
    // a compiled hub always limits attempts, while a source one does so only
    // with NODE_ENV=production, so the limit appears for the first time exactly
    // here, and a 429 after roughly four sign-ups would be misread as the
    // origin check firing.
    {
      const signupEmail = `smoke-${Date.now()}@test.local`;
      const signupResponse = await fetch(`${authBaseUrl}/api/auth/sign-up/email`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: authBaseUrl },
        body: JSON.stringify({
          email: signupEmail,
          password: 'smoke-pass-12345',
          name: 'Smoke User',
        }),
      });
      if (signupResponse.status === 403) {
        const signupBody = await signupResponse.text();
        fail(
          `Auth sign-up from the server's own origin (${authBaseUrl}) was rejected with 403 — trustedOrigins does not contain it: ${signupBody}`
        );
      }
      if (!signupResponse.ok) {
        const signupBody = await signupResponse.text();
        fail(`Auth sign-up failed with ${signupResponse.status}: ${signupBody}`);
      }
      pass("POST /api/auth/sign-up/email with the server's own Origin → session created");

      const sessionCookie = buildSessionCookieHeader(signupResponse);

      // Three attempts in ten seconds are Better Auth's limit for one address.
      const attempts: number[] = [];
      for (let attempt = 0; attempt < 4; attempt += 1) {
        const signIn = await fetch(`${authBaseUrl}/api/auth/sign-in/email`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Origin: authBaseUrl },
          body: JSON.stringify({ email: signupEmail, password: 'not-the-password' }),
        });
        attempts.push(signIn.status);
      }
      if (attempts.join() !== '401,401,401,429')
        fail(
          `expected wrong passwords: 401,401,401,429 | received: ${attempts.join()} — the compiled hub does not limit sign-in attempts`
        );
      pass('POST /api/auth/sign-in/email limits wrong passwords');

      console.log('\n🔌 Running deprecated Cursor connector smoke...');
      await smokeDeprecatedCursorConnector(PORT, sessionCookie, hub.errorText());

      if (fakeChatGpt) {
        console.log('\n🔌 Running ChatGPT connector smoke...');
        await smokeChatGptConnector(PORT, sessionCookie);
      } else {
        console.log(
          `\n⏭️  ChatGPT connector smoke skipped — port ${CHATGPT_CALLBACK_PORT} is already bound.`
        );
      }
      const runningHub = hub;
      await smokeBinaryApplication({
        baseUrl: authBaseUrl,
        cookie: sessionCookie,
        runtimePath,
        home: tmpHome,
        version: VERSION,
        restart: async () => {
          await runningHub.stop();
          assertNoModuleResolutionFailures(runningHub.errorText(), 'hub stderr');
          await runningHub.start();
        },
        runtimeProcesses: {
          baseline: () => runningHub.captureRuntimeBaseline(),
          observe: () => runningHub.observeRuntime(),
          waitForExit: () => runningHub.waitForRuntimeExit(),
        },
      });
      pass(
        'Authenticated chat CRUD, WebSocket activity, Local runtime health and SQLite restart persistence'
      );
    }

    // Last, because it ends the hub. The smoke's own cleanup below still runs if this fails.
    await smokeGracefulStop({
      hub,
      binaryPath,
      home: tmpHome,
      env: hubEnv,
    });
  } finally {
    try {
      await hub?.stop();
      assertNoModuleResolutionFailures(hub?.errorText() ?? '', 'hub stderr');
    } finally {
      fakeChatGpt?.stop();
      removeTempDir(tmpHome);
    }
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

console.log(`\n🧪 Binary smoke test — platform: ${PLATFORM.arch}`);
console.log(`   Can execute on this host: ${CAN_EXECUTE}`);

try {
  if (!SKIP_BUILD) {
    await buildBinary();
    await archiveAssets();
  } else {
    validatePrebuiltDistribution();
  }

  validateLayout();
  await validateReleaseArchive();
  await smokeLocalInstaller();

  if (CAN_EXECUTE) {
    await smokeRuntimeBinary();
    if (PLATFORM.arch === 'linux-x64' && existsSync(RAW_RUNTIME_ASSET_PATH)) {
      await smokeRuntimeBinary(RAW_RUNTIME_ASSET_PATH);
    }
    await smokeTest();
    console.log('\n✅ All runtime assertions passed.');
  } else {
    console.log('\n✅ Packaging validation passed (runtime test skipped — cross-platform).');
  }
} catch (caught) {
  if (!(caught instanceof SmokeFailure)) console.error(`  ❌ ${describeFailure(caught)}`);
  process.exitCode = 1;
}
