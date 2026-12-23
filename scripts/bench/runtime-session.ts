/**
 * What the benchmarks that drive `mangostudio-runtime` over stdio share: naming the binaries,
 * running one child per sample, and describing the host in the result.
 */

import { arch, cpus, platform, release, totalmem } from 'node:os';
import { resolve } from 'node:path';

import { Session } from '@mangostudio/protocol';
import { spawnPort } from '@mangostudio/protocol/spawn';
import {
  RUNTIME_CONTRACT_NAME,
  RUNTIME_CONTRACT_VERSION,
} from '@mangostudio/shared/runtime-contract';

import { fatal } from '../lib/args';
import { ROOT_DIR } from '../lib/config';
import { newestWorkspaceBuild } from './runtime-binary';

const DEFAULT_TIMEOUT_MS = 120_000;

export interface Candidate {
  readonly label: string;
  readonly binary: string;
}

/**
 * `label=path`, or a bare path (labelled `binary`); labels keep interleaved results apart.
 * @example parseCandidate('head=target/release/mangostudio-runtime').label // 'head'
 */
export function parseCandidate(argument: string): Candidate {
  const separator = argument.indexOf('=');
  if (separator <= 0) return { label: 'binary', binary: resolve(argument) };
  return { label: argument.slice(0, separator), binary: resolve(argument.slice(separator + 1)) };
}

/**
 * The binaries a benchmark was given, or the newest workspace build when it was given none. Exits
 * when a binary is missing or two share a label: samples are kept by label, so two binaries under
 * one label would be reported as one.
 * @example const candidates = await resolveCandidates(['base=./old', 'head=./new']);
 */
export async function resolveCandidates(args: readonly string[]): Promise<Candidate[]> {
  const candidates = args.map(parseCandidate);
  if (candidates.length === 0) {
    const newest = await newestWorkspaceBuild(ROOT_DIR);
    if (!newest) {
      fatal(
        'No runtime binary. Build one with `cargo build --profile release-fast -p mangostudio-runtime --locked`.'
      );
    }
    candidates.push({ label: 'binary', binary: newest });
  }
  for (const { binary } of candidates) {
    if (!(await Bun.file(binary).exists())) fatal(`No such binary: ${binary}`);
  }
  const labels = candidates.map(({ label }) => label);
  if (new Set(labels).size !== labels.length) {
    fatal(`binary labels must be unique | received: ${labels.join(', ')}`);
  }
  return candidates;
}

export interface RuntimeChild {
  readonly binary: string;
  /** Set on top of this process's environment; name a throwaway `MANGO_HOME` here. */
  readonly env: Readonly<Record<string, string>>;
  readonly handshakeTimeoutMs?: number;
}

/**
 * Spawns a child, opens a session like the hub does, and stops the child after `body`. The
 * handshake is not awaited, because `runtime-results.ts` times it: a body awaits `session.ready`
 * or `warmUp(session)` first. A failure carries the end of the child's stderr.
 * @example await withRuntime({ binary, env: { MANGO_HOME: home } }, (session) => warmUp(session));
 */
export async function withRuntime<T>(
  child: RuntimeChild,
  body: (session: Session, pid: number) => Promise<T>
): Promise<T> {
  const peer = spawnPort({
    argv: [child.binary, '--stdio'],
    env: { ...(process.env as Record<string, string>), ...child.env },
  });
  if (peer.pid === undefined) {
    throw new Error(
      `could not start ${child.binary}: ${peer.stderrTail().trim() || 'no pid assigned'}`
    );
  }
  const session = new Session(peer.port, {
    peer: { name: 'mangostudio-bench', version: 'bench', role: 'hub' },
    capabilities: { contracts: { [RUNTIME_CONTRACT_NAME]: RUNTIME_CONTRACT_VERSION } },
    handshakeTimeoutMs: child.handshakeTimeoutMs ?? DEFAULT_TIMEOUT_MS,
  });
  try {
    return await body(session, peer.pid);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`${reason}\nRuntime stderr:\n${peer.stderrTail().trim().slice(-2_000)}`);
  } finally {
    session.closeNow();
    await peer.terminate();
  }
}

/** Handshake plus one request: the first one pays lazy initialisation no sample should be charged for. */
export async function warmUp(session: Session): Promise<void> {
  await session.ready;
  await session.request('runtime.health', {}, { timeoutMs: DEFAULT_TIMEOUT_MS });
}

/** Peak resident set size in kB (`VmHWM`), or null where `/proc` has none. */
export async function peakRssKb(pid: number): Promise<number | null> {
  const status = await Bun.file(`/proc/${pid}/status`)
    .text()
    .catch(() => '');
  const kb = /^VmHWM:\s+(\d+) kB/m.exec(status)?.[1];
  return kb === undefined ? null : Number(kb);
}

/** The host a result was measured on. @example hostEnvironment().cpu // 'AMD Ryzen 9 x32' */
export function hostEnvironment() {
  const cpu = cpus();
  return {
    os: `${platform()} ${release()} ${arch()}`,
    cpu: `${cpu[0]?.model.trim() ?? 'unknown'} x${cpu.length}`,
    memoryGiB: Math.round(totalmem() / 2 ** 30),
  };
}
