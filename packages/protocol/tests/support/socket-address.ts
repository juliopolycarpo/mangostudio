/**
 * The one owner of local-socket addresses in the protocol tests.
 *
 * `listenIpc` preserves a public socket path on close (the transport cannot prove
 * it still owns the file), so every test that listens leaves a file behind unless
 * the test removes it. This module hands out addresses inside a per-run temporary
 * directory, removes them after every case even when the case failed, and fails
 * the suite when anything is still lying around in that directory.
 *
 * Paths stay short: a Unix `sun_path` holds about 104 bytes, and the address is
 * `<tmpdir>/mps-XXXXXX/<n>.sock`.
 */

import { afterAll, afterEach } from 'bun:test';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const WINDOWS = process.platform === 'win32';

/** Hands out socket addresses and takes them back. */
export class SocketTestHome {
  readonly #label: string;
  readonly #issued = new Set<string>();
  #directory: string | undefined;
  #sequence = 0;

  constructor(label: string) {
    this.#label = label;
  }

  /** A fresh address no other case in this run uses. Nothing exists at it yet. */
  nextAddress(): string {
    this.#sequence += 1;
    const address = WINDOWS
      ? `\\\\.\\pipe\\mango-${this.#label}-${process.pid}-${this.#sequence}`
      : join(this.#ensureDirectory(), `${this.#sequence}.sock`);
    this.#issued.add(address);
    return address;
  }

  /** Removes every file issued so far. Run after each case, pass or fail. */
  release(): void {
    if (WINDOWS) {
      this.#issued.clear();
      return;
    }
    for (const address of this.#issued) rmSync(address, { force: true });
    this.#issued.clear();
  }

  /**
   * Removes the run directory, then throws when a file was left in it. Run once
   * after the last case.
   */
  verifyNoLeftovers(): void {
    const directory = this.#directory;
    if (directory === undefined) return;
    const leaked = readdirSync(directory).map((name) => join(directory, name));
    rmSync(directory, { recursive: true, force: true });
    this.#directory = undefined;
    if (leaked.length > 0) {
      throw new Error(
        `(${this.#label} socket tests): expected no socket files left behind | received ${leaked.length}: ${leaked.join(', ')}`
      );
    }
  }

  #ensureDirectory(): string {
    if (this.#directory === undefined) {
      this.#directory = mkdtempSync(join(tmpdir(), 'mps-'));
      // A crashed or aborted run never reaches `afterAll`; the exit hook still runs.
      const directory = this.#directory;
      process.once('exit', () => rmSync(directory, { recursive: true, force: true }));
    }
    return this.#directory;
  }
}

/**
 * A `SocketTestHome` wired to the calling test file: addresses are removed after
 * every case and the leftover check runs after the last one.
 *
 * @example
 * const sockets = useSocketTestHome('protocol-test');
 * const path = sockets.nextAddress();
 */
export function useSocketTestHome(label: string): SocketTestHome {
  const home = new SocketTestHome(label);
  afterEach(() => home.release());
  afterAll(() => home.verifyNoLeftovers());
  return home;
}
