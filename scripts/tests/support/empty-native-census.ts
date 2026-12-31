import type { NativeProcess } from '../../lib/native-bun-qualification-process';

/** A process census that finds nothing still running. */
export async function emptyNativeCensus(): Promise<NativeProcess[]> {
  await Promise.resolve();
  return [];
}
