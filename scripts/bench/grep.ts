#!/usr/bin/env bun

/**
 * Measures `fs.grep` on a real `mangostudio-runtime` child over stdio.
 *
 * The runtime compiles a grep pattern and builds its QuickJS context once per
 * operation, and the cost of that is only visible next to the work it is
 * amortised over. This drives the real binary through the protocol SDK the way
 * the hub does and reports, per scenario:
 *
 *   - `files-1`, `files-100`, `files-1000`: grep elapsed time over that many small files
 *   - `large-file`: elapsed time and throughput over one large file
 *   - `cancel`: latency from aborting a catastrophic match to the peer's answer
 *   - peak resident set size of the child (Linux `VmHWM`; 0 elsewhere)
 *
 * Every sample is a fresh child under a throwaway `MANGO_HOME`, so peak RSS is
 * the scenario's own and no sample warms another. The developer's real
 * `~/.mango` is never read or written. Compare two builds by running the same
 * command against each binary on a quiet machine.
 *
 * Usage:
 *   bun run scripts/bench/grep.ts                        # newest target/ build
 *   bun run scripts/bench/grep.ts <binary> --runs 15
 *   bun run scripts/bench/grep.ts base=<old-binary> head=<new-binary> --runs 15 --warmup 3
 *   bun run scripts/bench/grep.ts <binary> --scenario files-1000,cancel --json
 *   bun run scripts/bench/grep.ts <binary> --large-mib 64
 *   bun run scripts/bench/grep.ts <binary> --restricted  # capability walk, as under a path policy
 *   bun run scripts/bench/grep.ts <binary> --scenario large-file --pattern '(\d+)-NEEDLE$' --ignore-case
 *
 * Several binaries rotate their run order (ABBA for two). Each sample records the match count and the
 * runtime's `truncated` flag: a time near 2,100 ms with `truncated` is a file that
 * ran out of its 2 s budget, not the scan time.
 */

import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { loadavg, tmpdir } from 'node:os';
import { join } from 'node:path';

import type { Session } from '@mangostudio/protocol';
import { RESERVED_ERROR_CODES } from '@mangostudio/protocol';

import { fatal, parseArgs } from '../lib/args';
import { rotatedOrder } from '../lib/bench-order';
import { interquartileSpread, type LatencySummary, summarizeLatencies } from '../lib/latency-stats';
import { header, info, log } from '../lib/log';
import { buildProfileOf } from './runtime-binary';
import {
  type Candidate,
  hostEnvironment,
  peakRssKb,
  resolveCandidates,
  warmUp,
  withRuntime,
} from './runtime-session';
import { runtimeVersion } from './runtime-version';

const REQUEST_TIMEOUT_MS = 120_000;
const CANCEL_AFTER_MS = 200;
const SCENARIOS = ['files-1', 'files-100', 'files-1000', 'large-file', 'cancel'] as const;
type Scenario = (typeof SCENARIOS)[number];

/**
 * A lookbehind and a capture, so QuickJS has to run it, with one required literal
 * (`-needle`) the runtime's prefilter can search for. A line in a large file has
 * `brown fox` but not `-needle`: `--pattern 'brown fox.*-needle$'` puts the literal on
 * every line (no prefilter gain) and `--pattern '(\d+)$'` has none at all.
 */
const DEFAULT_PATTERN = String.raw`(?<=id=)(\d+)-needle$`;
const SMALL_FILE_LINES = 40;
const LARGE_FILLER = 'the quick brown fox jumps over the lazy dog id=12345 and again id=6 needle';
const LARGE_HIT = 'the quick brown fox jumps over the lazy dog id=12345 and again id=6-needle';
/** One hit per block keeps the answer small, so the time is the scan and not the response. */
const LARGE_BLOCK = `${`${LARGE_FILLER}\n`.repeat(4095)}${LARGE_HIT}\n`;

interface Sample {
  /** Request sent until the answer arrived (cancel: abort until the answer), in ms. */
  readonly elapsedMs: number;
  /** Peak resident set size of the child in kB; 0 where unavailable. */
  readonly peakRssKb: number;
  readonly matches: number;
  readonly filesScanned: number;
  /** The runtime's `truncated` flag: a limit was hit or a file ran out of its time budget. */
  readonly truncated: boolean;
}

interface Fixture {
  readonly path: string;
  readonly bytes: number;
}

function printHelp(): never {
  log(`Usage: bun run scripts/bench/grep.ts [[label=]binary ...] [--runs N] [--warmup N] [--scenario a,b] [--large-mib N] [--pattern REGEX] [--ignore-case] [--restricted] [--json]

  [label=]binary   mangostudio-runtime executables; several are interleaved run by run,
                   in a rotating order (ABBA for two)
                   (default: newest of target/release, target/release-fast, target/debug)
  --runs N         Measured runs per scenario (default 15)
  --warmup N       Untimed runs per binary before measuring (default 0)
  --scenario LIST  Comma-separated subset of: ${SCENARIOS.join(', ')}
  --large-mib N    Size of the large-file fixture (default 32)
  --pattern REGEX  Pattern for every scenario but \`cancel\` (default: a lookbehind with one literal)
  --ignore-case    Send \`caseInsensitive: true\`
  --restricted     Send a path policy, as a restricted chat does (capability walk and reads)
  --json           Print only the JSON result
  --help           Show this help message`);
  process.exit(0);
}

/** `count` small files of `SMALL_FILE_LINES` lines, one in five lines matching. */
async function writeSmallFiles(directory: string, count: number): Promise<Fixture> {
  await mkdir(directory, { recursive: true });
  const lines = Array.from({ length: SMALL_FILE_LINES }, (_, index) =>
    index % 5 === 0 ? `entry id=${index}-needle` : `filler line ${index} without a hit`
  );
  const content = `${lines.join('\n')}\n`;
  for (let index = 0; index < count; index += 1) {
    await writeFile(join(directory, `file-${index}.txt`), content);
  }
  return { path: directory, bytes: Buffer.byteLength(content) * count };
}

async function writeLargeFile(directory: string, mib: number): Promise<Fixture> {
  await mkdir(directory, { recursive: true });
  const target = mib * 2 ** 20;
  const parts: string[] = [];
  let bytes = 0;
  while (bytes < target) {
    parts.push(LARGE_BLOCK);
    bytes += Buffer.byteLength(LARGE_BLOCK);
  }
  const path = join(directory, 'large.txt');
  await writeFile(path, parts.join(''));
  return { path: directory, bytes };
}

/** A line that backtracks catastrophically until the runtime's per-file budget expires. */
async function writeCatastrophicFile(directory: string): Promise<Fixture> {
  await mkdir(directory, { recursive: true });
  const content = `${'a'.repeat(50_000)}b\n`;
  await writeFile(join(directory, 'slow.txt'), content);
  return { path: directory, bytes: Buffer.byteLength(content) };
}

/**
 * `restrictedTo` mirrors the shape the hub sends for a restricted chat
 * (`runtimePathPolicy`: allowed roots, denied roots and a containment root all
 * naming the fixture). With a path policy the runtime walks and reads through
 * directory capabilities (`scan_opened_file`) instead of ambient paths. It
 * approximates a pinned chat's policy; it is not one.
 */
function grepParams(
  fixture: Fixture,
  pattern: string,
  maxFileSizeBytes: number,
  restrictedTo: string | undefined,
  caseInsensitive: boolean
) {
  return {
    ...(restrictedTo
      ? {
          pathPolicy: {
            allowedRoots: [restrictedTo],
            deniedRoots: [],
            containmentRoot: restrictedTo,
          },
        }
      : {}),
    pattern,
    inputPath: fixture.path,
    resolvedPath: fixture.path,
    caseInsensitive,
    maxResults: 10_000_000,
    maxMatchesPerFile: 10_000_000,
    maxFileSizeBytes,
    includeDotfiles: false,
  };
}

interface GrepResult {
  readonly matches: readonly unknown[];
  readonly filesScanned: number;
  readonly truncated: boolean;
}

async function timedGrep(
  session: Session,
  pid: number,
  params: ReturnType<typeof grepParams>
): Promise<Sample> {
  const startedAt = performance.now();
  const result = (await session.request('fs.grep', params, {
    timeoutMs: REQUEST_TIMEOUT_MS,
  })) as GrepResult;
  const elapsedMs = performance.now() - startedAt;
  return {
    elapsedMs,
    peakRssKb: (await peakRssKb(pid)) ?? 0,
    matches: result.matches.length,
    filesScanned: result.filesScanned,
    truncated: result.truncated,
  };
}

async function cancelledGrep(
  session: Session,
  pid: number,
  params: ReturnType<typeof grepParams>
): Promise<Sample> {
  const controller = new AbortController();
  const pending = session
    .request('fs.grep', params, { timeoutMs: REQUEST_TIMEOUT_MS, signal: controller.signal })
    .then(
      () => ({ answered: true as const }),
      (error: unknown) => ({ answered: false as const, error })
    );
  await Bun.sleep(CANCEL_AFTER_MS);
  const abortedAt = performance.now();
  controller.abort();
  const outcome = await pending;
  const elapsedMs = performance.now() - abortedAt;
  if (outcome.answered) {
    throw new Error(
      `expected the catastrophic grep to still be running ${CANCEL_AFTER_MS} ms in | received: an answer before the abort`
    );
  }
  // Only the peer's own cancellation answer is a valid sample; any other failure
  // (protocol error, early grep error) would record a plausible latency for a bad run.
  const code = (outcome.error as { code?: unknown } | null)?.code;
  if (code !== RESERVED_ERROR_CODES.CANCELLED) {
    const reason = outcome.error instanceof Error ? outcome.error.message : String(outcome.error);
    throw new Error(
      `expected the aborted grep to end with ${RESERVED_ERROR_CODES.CANCELLED} | received: ${String(code)}: ${reason}`
    );
  }
  return {
    elapsedMs,
    peakRssKb: (await peakRssKb(pid)) ?? 0,
    matches: 0,
    filesScanned: 0,
    truncated: false,
  };
}

function summarize(samples: readonly Sample[], pick: (sample: Sample) => number): LatencySummary {
  return summarizeLatencies(samples.map(pick));
}

async function environmentNotes(candidates: readonly Candidate[]) {
  const binaries = await Promise.all(
    candidates.map(async ({ label, binary }) => ({
      label,
      binary,
      buildProfile: buildProfileOf(binary),
      binaryBytes: (await stat(binary)).size,
      runtimeVersion: await runtimeVersion(binary, AbortSignal.timeout(15_000)),
    }))
  );
  return {
    ...hostEnvironment(),
    bun: Bun.version,
    binaries,
    pattern,
    ignoreCase,
    order: 'rotated every run: ABBA for two candidates',
    restricted,
  };
}

const { flags, values, positional } = parseArgs({
  booleanFlags: ['--json', '--restricted', '--ignore-case'],
  valueFlags: ['--runs', '--warmup', '--scenario', '--large-mib', '--pattern'],
});
if (flags['--help']) printHelp();
const pattern = values['--pattern'] ?? DEFAULT_PATTERN;
const ignoreCase = flags['--ignore-case'] ?? false;

const candidates = await resolveCandidates(positional);

const runs = Number(values['--runs'] ?? 15);
if (!Number.isInteger(runs) || runs < 1) {
  fatal(`\`--runs\` must be a positive integer | received: ${values['--runs']}`);
}
const warmup = Number(values['--warmup'] ?? 0);
if (!Number.isInteger(warmup) || warmup < 0) {
  fatal(`\`--warmup\` must be a non-negative integer | received: ${values['--warmup']}`);
}
const largeMib = Number(values['--large-mib'] ?? 32);
if (!Number.isInteger(largeMib) || largeMib < 1) {
  fatal(`\`--large-mib\` must be a positive integer | received: ${values['--large-mib']}`);
}
const requested = (values['--scenario'] ?? SCENARIOS.join(',')).split(',');
const unknown = requested.filter((name) => !(SCENARIOS as readonly string[]).includes(name));
if (unknown.length > 0) {
  fatal(`unknown scenario ${unknown.join(', ')} | expected one of: ${SCENARIOS.join(', ')}`);
}
const scenarios = requested as Scenario[];
const quiet = flags['--json'] ?? false;
const restricted = flags['--restricted'] ?? false;

if (!quiet) {
  header('fs.grep benchmark');
  info(
    `${candidates.map(({ label, binary }) => `${label}=${binary} (${buildProfileOf(binary)})`).join(' vs ')} — ${runs} run(s) per scenario (after ${warmup} warm-up), interleaved: ${scenarios.join(', ')}`
  );
}

// First: a binary that cannot report its version must not cost the measured runs.
const environment = await environmentNotes(candidates);
const scratch = await mkdtemp(join(tmpdir(), 'mango-grep-bench-'));
const results: Record<string, unknown> = {};
try {
  const fixtures: Record<Scenario, () => Promise<Fixture>> = {
    'files-1': () => writeSmallFiles(join(scratch, 'files-1'), 1),
    'files-100': () => writeSmallFiles(join(scratch, 'files-100'), 100),
    'files-1000': () => writeSmallFiles(join(scratch, 'files-1000'), 1000),
    'large-file': () => writeLargeFile(join(scratch, 'large'), largeMib),
    cancel: () => writeCatastrophicFile(join(scratch, 'cancel')),
  };
  for (const scenario of scenarios) {
    const fixture = await fixtures[scenario]();
    const params = grepParams(
      fixture,
      scenario === 'cancel' ? '^(a+)+$' : pattern,
      Math.max(fixture.bytes, 1) + 1,
      restricted ? scratch : undefined,
      ignoreCase
    );
    const samples = new Map<string, Sample[]>(candidates.map(({ label }) => [label, []]));
    const loadBefore = loadavg()[0] ?? 0;
    // The order rotates every run (ABBA for two binaries), so no binary always
    // runs first and drift in machine load hits every binary alike. The index is
    // the measured run number: the first measured run starts with the first
    // binary whatever the warm-up count, and warm-ups (negative) rotate on their own.
    for (let run = -warmup; run < runs; run += 1) {
      for (const { label, binary } of rotatedOrder(candidates, run)) {
        const home = join(scratch, `home-${scenario}-${label}-${run + warmup}`);
        const sample = await withRuntime(
          { binary, env: { MANGO_HOME: home } },
          async (session, pid) => {
            await warmUp(session);
            return scenario === 'cancel'
              ? await cancelledGrep(session, pid, params)
              : await timedGrep(session, pid, params);
          }
        );
        if (run < 0) continue;
        samples.get(label)?.push(sample);
        if (!quiet) {
          // `truncated` with a ~2,000 ms time is the runtime's per-file budget, not the scan.
          info(
            `  ${scenario} ${label} run ${run + 1}/${runs}: ${sample.elapsedMs.toFixed(1)} ms, ${sample.matches} match(es)${sample.truncated ? ', truncated' : ''}`
          );
        }
      }
    }
    const perBinary: Record<string, unknown> = {};
    for (const [label, own] of samples) {
      const first = own[0] as Sample;
      const elapsed = summarize(own, (sample) => sample.elapsedMs);
      perBinary[label] = {
        filesScanned: first.filesScanned,
        matches: first.matches,
        elapsedMs: { ...elapsed, ...interquartileSpread(own.map((sample) => sample.elapsedMs)) },
        peakRssKb: {
          ...summarize(own, (sample) => sample.peakRssKb),
          ...interquartileSpread(own.map((sample) => sample.peakRssKb)),
        },
        ...(scenario === 'large-file'
          ? {
              throughputMiBPerS:
                Math.round((fixture.bytes / 2 ** 20 / (elapsed.median / 1000)) * 10) / 10,
            }
          : {}),
        rawElapsedMs: own.map((sample) => Math.round(sample.elapsedMs * 10) / 10),
        rawMatches: own.map((sample) => sample.matches),
        rawTruncated: own.map((sample) => sample.truncated),
        rawPeakRssKb: own.map((sample) => sample.peakRssKb),
      };
    }
    results[scenario] = {
      fixtureBytes: fixture.bytes,
      loadAverage1mBefore: loadBefore,
      loadAverage1mAfter: loadavg()[0] ?? 0,
      binaries: perBinary,
    };
  }
} finally {
  // A failure is left uncaught: `fatal` would exit before this removes the fixtures.
  await rm(scratch, { recursive: true, force: true });
}

console.log(JSON.stringify({ environment, runs, warmup, scenarios: results }, null, 2));
