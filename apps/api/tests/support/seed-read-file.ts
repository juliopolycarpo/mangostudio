import { join } from 'node:path';

import { executeReadFile } from '../../src/services/tools/builtin/read-file';

/** Writes a file and reads it through the read tool, so a later edit is allowed to change it. */
export async function writeAndReadFile(
  directory: string,
  name: string,
  content: string,
  context: Parameters<typeof executeReadFile>[1],
  maxLines?: number
): Promise<string> {
  const path = join(directory, name);
  await Bun.write(path, content);
  await executeReadFile({ path, maxLines }, context);
  return path;
}
