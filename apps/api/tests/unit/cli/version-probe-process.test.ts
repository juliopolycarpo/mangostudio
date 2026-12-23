import { describe, expect, it } from 'bun:test';

import {
  probeVersion,
  type VersionProbeOptions,
  type VersionProbeProcess,
} from '../../../src/cli/version-probe-process';

class FakeVersionProcess implements VersionProbeProcess {
  readonly output: ReadableStream<Uint8Array>;
  readonly exited: Promise<number>;

  constructor(text: string, exitCode: number) {
    this.output = new Response(text).body as ReadableStream<Uint8Array>;
    this.exited = Promise.resolve(exitCode);
  }

  kill(): void {}
}

const probe = (text: string, exitCode: number, options?: VersionProbeOptions) =>
  probeVersion(
    () => new FakeVersionProcess(text, exitCode),
    (child) => child.output,
    'tool --version',
    options
  );

describe('probeVersion', () => {
  it('returns the trimmed output', async () => {
    expect(await probe(' 1.2.3\n', 0)).toEqual({ version: '1.2.3' });
  });

  it('names a non-zero exit, whatever was printed', async () => {
    expect(await probe('1.2.3', 2)).toEqual({ error: 'exited with code 2' });
  });

  it('names an empty output', async () => {
    expect(await probe('\n', 0)).toEqual({ error: 'printed no version' });
  });

  it('returns the message of a spawn that throws', async () => {
    const result = await probeVersion(
      (): FakeVersionProcess => {
        throw new Error('permission denied');
      },
      (child) => child.output,
      'tool --version'
    );
    expect(result).toEqual({ error: 'permission denied' });
  });

  it('reads only the first line of a banner, and reports it on a non-zero exit', async () => {
    const banner = { banner: true };
    expect(await probe('Tool_9.6\r\nmore', 0, banner)).toEqual({ version: 'Tool_9.6' });
    expect(await probe('unknown option\nusage', 1, banner)).toEqual({ error: 'unknown option' });
    expect(await probe('', 1, banner)).toEqual({ error: 'exited with code 1' });
  });
});
