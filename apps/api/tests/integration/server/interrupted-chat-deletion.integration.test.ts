import { describe, expect, it } from 'bun:test';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { fixtureHomeEnv } from '../../../../../scripts/lib/temp-home';
import type { ChatFiles } from '../../support/chat-files-fixture';
import { createManagedProcessFixture } from '../../support/fixtures/managed-process';
import { waitUntil } from '../../support/wait-until';

const ENTRY = join(import.meta.dir, '../../../src/index.ts');
const KILLED_HUB = fileURLToPath(
  new URL('../../support/fixtures/interrupted-chat-deletion.ts', import.meta.url)
);

const filesOf = ({ attachment, image, checkpointBlob }: ChatFiles): string[] => [
  attachment,
  image,
  checkpointBlob,
];

describe('a chat deletion cut short by a killed hub', () => {
  it('is finished by the next start, and leaves the other chat alone', async () => {
    const running = await createManagedProcessFixture({ tempPrefix: 'mango-killed-delete-' });
    const env = {
      ...(process.env as Record<string, string>),
      NODE_ENV: 'production',
      ...fixtureHomeEnv(running.tempDir),
      API_PORT: String(running.port),
      API_HOST: '127.0.0.1',
      MANGOSTUDIO_DEFAULT_API_HOST: '',
      MANGOSTUDIO_DIAGNOSTIC_LOGS: '0',
      BETTER_AUTH_SECRET: 'test-secret-at-least-32-characters-long',
      DATABASE_PATH: join(running.tempDir, 'database.sqlite'),
      UPLOADS_DIR: join(running.tempDir, 'uploads'),
      IMAGES_DIR: join(running.tempDir, 'images'),
      CHECKPOINTS_DIR: join(running.tempDir, 'checkpoints'),
    };
    try {
      const killed = Bun.spawn(['bun', KILLED_HUB], { env, stdout: 'pipe', stderr: 'pipe' });
      const [output, errors] = await Promise.all([
        new Response(killed.stdout).text(),
        new Response(killed.stderr).text(),
        killed.exited,
      ]);
      expect(errors).not.toContain('error:');
      const { deleted, kept } = JSON.parse(output) as { deleted: ChatFiles; kept: ChatFiles };
      expect(filesOf(deleted).filter(existsSync)).toEqual(filesOf(deleted));

      running.spawn({ cmd: ['bun', ENTRY, '__serve', String(running.port)], env });
      // The hub removes them after it listens; the assertion below names what is left.
      await waitUntil(
        () => !filesOf(deleted).some(existsSync),
        'removal of the deleted chat files',
        20_000
      ).catch(() => undefined);

      expect(filesOf(deleted).filter(existsSync)).toEqual([]);
      expect(filesOf(kept).filter(existsSync)).toEqual(filesOf(kept));
    } finally {
      await running.cleanup();
      await running.assertReleased();
    }
  }, 60_000);
});
