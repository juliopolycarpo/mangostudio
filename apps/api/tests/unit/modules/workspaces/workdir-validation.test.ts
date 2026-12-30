/**
 * Hub facade smoke for workdir validation. Runtime owns the filesystem checks.
 */

import { describe, expect, it } from 'bun:test';
import { realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import {
  requireValidWorkdir,
  validateWorkdir,
  WorkdirValidationError,
} from '../../../../src/modules/workspaces/application/workdir-validation';
import { useFixtureDirs } from '../../../support/remove-fixture-dir';

const createTempDir = useFixtureDirs('workdir-validation');

describe('validateWorkdir facade', () => {
  it('returns the resolved path for an existing directory', async () => {
    const root = createTempDir();

    expect(await validateWorkdir(root)).toEqual({ ok: true, resolvedPath: await realpath(root) });
  });

  it('throws a typed error when a caller requires a valid directory', async () => {
    const root = createTempDir();
    await writeFile(join(root, 'file.txt'), 'file');

    await expect(requireValidWorkdir(join(root, 'missing'))).rejects.toBeInstanceOf(
      WorkdirValidationError
    );
  });
});
