/**
 * Hub facade smoke tests. Algorithm coverage lives with the runtime that serves
 * `workspace.browse` (`crates/mangostudio-runtime`).
 */

import { describe, expect, it } from 'bun:test';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';

import { listDirectory } from '../../../../src/modules/workspaces/application/directory-browser';
import {
  requireValidWorkdir,
  validateWorkdir,
  WorkdirValidationError,
} from '../../../../src/modules/workspaces/application/workdir-validation';
import { useFixtureDirs } from '../../../support/remove-fixture-dir';

const createTempDir = useFixtureDirs('directory-browser');

describe('workspace facades', () => {
  it('listDirectory still returns DirectoryBrowserError for relative paths', async () => {
    await expect(listDirectory('relative/path')).rejects.toMatchObject({
      name: 'DirectoryBrowserError',
      code: 'VALIDATION',
    });
  });

  it('listDirectory browses through the runtime client', async () => {
    const root = createTempDir();
    await mkdir(join(root, 'child'));

    const result = await listDirectory(root);
    expect(result.entries.map((entry) => entry.name)).toEqual(['child']);
  });

  it('validateWorkdir and requireValidWorkdir keep hub error types', async () => {
    const root = createTempDir();

    expect(await validateWorkdir(root)).toMatchObject({ ok: true });
    await expect(requireValidWorkdir(join(root, 'missing'))).rejects.toBeInstanceOf(
      WorkdirValidationError
    );
  });
});
