import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

/** Every `.ts` and `.tsx` file under `directory`, as absolute paths. */
export function typescriptFilesUnder(directory: string): string[] {
  return readdirSync(directory, { recursive: true, encoding: 'utf8' })
    .filter((entry) => entry.endsWith('.ts') || entry.endsWith('.tsx'))
    .map((entry) => join(directory, entry))
    .filter((path) => statSync(path).isFile());
}
