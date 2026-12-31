import { describe, expect, it } from 'bun:test';
import { existsSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SocketTestHome } from './support/socket-address';

const WINDOWS = process.platform === 'win32';

function listenAt(path: string): Promise<ReturnType<typeof createServer>> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(path, () => resolve(server));
  });
}

describe.skipIf(WINDOWS)('SocketTestHome (POSIX socket files)', () => {
  it('hands out short addresses inside a per-run temp directory, not the runtime directory', () => {
    const home = new SocketTestHome('hygiene');
    try {
      const address = home.nextAddress();
      expect(
        address.startsWith(join(tmpdir(), 'mps-')),
        `(address): expected a path under ${join(tmpdir(), 'mps-')}* | received: ${address}`
      ).toBe(true);
      expect(Buffer.byteLength(address)).toBeLessThan(104);
      expect(home.nextAddress()).not.toBe(address);
    } finally {
      home.release();
      home.verifyNoLeftovers();
    }
  });

  it('release removes the file of a listener that was never closed, as a failing case leaves it', async () => {
    const home = new SocketTestHome('hygiene');
    const address = home.nextAddress();
    const server = await listenAt(address);
    try {
      expect(existsSync(address), `(${address}): expected a socket file while listening`).toBe(
        true
      );
      home.release();
      expect(existsSync(address), `(${address}): expected the file removed by release`).toBe(false);
    } finally {
      server.close();
      home.verifyNoLeftovers();
    }
  });

  it('verifyNoLeftovers names a file left in the run directory', () => {
    const home = new SocketTestHome('hygiene');
    const address = home.nextAddress();
    writeFileSync(address, '');
    expect(() => home.verifyNoLeftovers()).toThrow(`received 1: ${address}`);
    expect(existsSync(address)).toBe(false);
  });
});
