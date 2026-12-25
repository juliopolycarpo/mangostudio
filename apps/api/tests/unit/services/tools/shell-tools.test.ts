import { describe, expect, it } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';

import { LOCAL_ENVIRONMENT_ID, renderShellCommand } from '@mangostudio/shared/environments';
import type { RuntimeShellKind as ShellKind } from '@mangostudio/shared/runtime-contract';

import { getDb } from '../../../../src/db/database';
import { environmentToolchainRepository } from '../../../../src/modules/environments/infrastructure/environment-toolchain-repository';
import {
  buildShellTool,
  normalizeShellToolSettings,
  SHELL_DEFAULT_MAX_OUTPUT_BYTES,
  SHELL_DEFAULT_TIMEOUT_SECONDS,
  SHELL_MAX_TIMEOUT_SECONDS,
  SHELL_MIN_TIMEOUT_SECONDS,
} from '../../../../src/services/tools/builtin/_shell-tool';
import { TOOL_EXECUTION_TIMEOUT_PARAM } from '../../../../src/services/tools/execution-timeout';
import { executeTool, getTool, registerTool } from '../../../../src/services/tools/registry';
import { mergeToolSettings } from '../../../../src/services/tools/settings-policy';
import type { ToolContext } from '../../../../src/services/tools/types';
import { removeFixtureDirSync } from '../../../support/remove-fixture-dir';
import { useIsolatedToolRegistry } from '../../../support/setup/tool-registry-baseline';
import { isShellAvailable } from '../../../support/shell-availability';
import { waitUntil } from '../../../support/wait-until';

const hasBash = isShellAvailable('bash');
const bunExecutable =
  process.platform === 'win32' ? process.execPath.replaceAll('\\', '/') : process.execPath;
const cwdCommand = renderShellCommand([bunExecutable, '-e', 'console.log(process.cwd())']);
const outsideDir = tmpdir();
const SHELL_KINDS: ShellKind[] = ['bash', 'zsh', 'powershell'];

function makeContext(parameters: Record<string, unknown> = {}): ToolContext {
  return { userId: 'u1', chatId: 'c1', parameters };
}

describe('buildShellTool', () => {
  it.each(SHELL_KINDS)('builds a registrable tool for %s', (kind) => {
    const tool = buildShellTool(kind);

    expect(tool.definition.name).toBe(kind);
    expect(tool.settings.category).toBe('system');
    // The model plans before it sees a result, so the limit has to be stated up front too.
    expect(tool.definition.description).toContain('ended when the command returns');
    expect(tool.settings.enabledByDefault).toBe(false);
    expect(tool.settings.canDisable).toBe(true);
    expect(tool.definition.parameters).toMatchObject({
      properties: { cwd: { type: 'string' } },
      required: ['command'],
      additionalProperties: false,
    });
  });

  it('tells the model the time limit in force, not only the default', () => {
    const tool = buildShellTool('bash');
    const describeWith = (parameters: Record<string, unknown>) =>
      tool.buildDefinition?.({ enabled: true, parameters }).description;

    expect(tool.definition.description).toContain('after 30 seconds is ended');
    expect(describeWith({ timeoutSeconds: 120 })).toContain('after 120 seconds is ended');
    expect(describeWith({ timeoutSeconds: 9_999 })).toContain(
      `after ${SHELL_MAX_TIMEOUT_SECONDS} seconds is ended`
    );
  });

  it('exposes timeout, output-size, and env-policy parameters', () => {
    const names = buildShellTool('bash').settings.parameterDescriptors.map((d) => d.name);
    expect(names).toEqual([
      TOOL_EXECUTION_TIMEOUT_PARAM,
      'maxOutputBytes',
      'allowedEnvVars',
      'deniedEnvVars',
      'checkpointWorkspaceWrites',
    ]);
  });

  it('keeps workspace checkpointing off unless the setting is exactly true', () => {
    const { settings } = buildShellTool('bash');
    expect(settings.defaultParameters.checkpointWorkspaceWrites).toBe(false);
    expect(settings.checkpointsOwnWrites?.({})).toBe(false);
    expect(settings.checkpointsOwnWrites?.({ checkpointWorkspaceWrites: 'true' })).toBe(false);
    expect(settings.checkpointsOwnWrites?.({ checkpointWorkspaceWrites: true })).toBe(true);
  });
});

describe('normalizeShellToolSettings', () => {
  it('falls back to defaults for missing values', () => {
    const settings = normalizeShellToolSettings({});
    expect(settings.timeoutSeconds).toBe(SHELL_DEFAULT_TIMEOUT_SECONDS);
    expect(settings.maxOutputBytes).toBe(SHELL_DEFAULT_MAX_OUTPUT_BYTES);
  });

  it('falls back to defaults for non-numeric values', () => {
    const settings = normalizeShellToolSettings({ timeoutSeconds: 'soon', maxOutputBytes: null });
    expect(settings.timeoutSeconds).toBe(SHELL_DEFAULT_TIMEOUT_SECONDS);
    expect(settings.maxOutputBytes).toBe(SHELL_DEFAULT_MAX_OUTPUT_BYTES);
  });

  it('clamps the timeout to its bounds', () => {
    expect(normalizeShellToolSettings({ timeoutSeconds: 1 }).timeoutSeconds).toBe(
      SHELL_MIN_TIMEOUT_SECONDS
    );
    expect(normalizeShellToolSettings({ timeoutSeconds: 999_999 }).timeoutSeconds).toBe(
      SHELL_MAX_TIMEOUT_SECONDS
    );
  });

  it('rounds fractional values before clamping', () => {
    expect(normalizeShellToolSettings({ timeoutSeconds: 45.7 }).timeoutSeconds).toBe(46);
  });

  it('defaults the env allow/deny lists to empty', () => {
    const settings = normalizeShellToolSettings({});
    expect(settings.allowedEnvVars).toEqual([]);
    expect(settings.deniedEnvVars).toEqual([]);
  });

  it('normalizes env allow/deny lists from arrays and newline strings', () => {
    const fromArray = normalizeShellToolSettings({ allowedEnvVars: [' GITHUB_TOKEN ', '', 'CI'] });
    expect(fromArray.allowedEnvVars).toEqual(['GITHUB_TOKEN', 'CI']);

    const fromString = normalizeShellToolSettings({ deniedEnvVars: 'HOME\n\nTMPDIR' });
    expect(fromString.deniedEnvVars).toEqual(['HOME', 'TMPDIR']);
  });
});

describe('normalizeShellToolSettings workspace checkpointing', () => {
  it('defaults checkpointWorkspaceWrites to false and accepts only a boolean true', () => {
    expect(normalizeShellToolSettings({}).checkpointWorkspaceWrites).toBe(false);
    expect(
      normalizeShellToolSettings({ checkpointWorkspaceWrites: 1 }).checkpointWorkspaceWrites
    ).toBe(false);
    expect(
      normalizeShellToolSettings({ checkpointWorkspaceWrites: true }).checkpointWorkspaceWrites
    ).toBe(true);
  });
});

describe('mergeToolSettings legacy shell timeout migration', () => {
  it('migrates saved timeoutMs values to timeoutSeconds', () => {
    const merged = mergeToolSettings(buildShellTool('bash'), {
      enabled: true,
      parameters: { timeoutMs: 20_000, maxOutputBytes: 1000 },
    });
    expect(merged.parameters.timeoutSeconds).toBe(20);
    expect(merged.parameters).not.toHaveProperty('timeoutMs');
  });
});

describe('shell tool registration and execution', () => {
  useIsolatedToolRegistry(() => registerTool(buildShellTool('bash')));

  it('registers the bash tool with expected metadata', () => {
    const tool = getTool('bash');
    expect(tool).toBeDefined();
    expect(tool?.settings.title).toBe('Bash shell');
  });

  it('stays disabled until explicitly enabled', async () => {
    let threw = false;
    try {
      await executeTool('bash', { command: 'echo hi' }, makeContext());
    } catch (error) {
      threw = true;
      expect((error as Error).message).toContain('disabled');
    }
    expect(threw).toBe(true);
  });

  it.skipIf(!hasBash)('executes a command when enabled', async () => {
    const result = (await executeTool('bash', { command: 'echo from-registry' }, makeContext(), {
      enabled: true,
      parameters: {},
    })) as { stdout: string; exitCode: number };

    expect(result.stdout.trim()).toBe('from-registry');
    expect(result.exitCode).toBe(0);
  });

  it.skipIf(!hasBash)(
    'prepends the environment toolchain node dir the resolver stored',
    async () => {
      const context = makeContext();
      const toolchainDir = mkdtempSync(join(tmpdir(), 'shell-toolchain-'));
      const nodeDir = join(toolchainDir, 'node', 'bin');
      const inheritedDirectory = (process.env.PATH ?? '').split(delimiter)[0] ?? '';
      mkdirSync(nodeDir, { recursive: true });
      try {
        await environmentToolchainRepository.upsert(
          context.userId,
          LOCAL_ENVIRONMENT_ID,
          { node: join(nodeDir, process.platform === 'win32' ? 'node.exe' : 'node'), bun: 'auto' },
          Date.now()
        );
        const result = (await executeTool(
          'bash',
          { command: renderShellCommand([bunExecutable, '-e', 'console.log(process.env.PATH)']) },
          context,
          { enabled: true, parameters: {} }
        )) as { stdout: string; stderr: string; exitCode: number };

        const pathEntries = result.stdout.trim().split(delimiter);
        expect(result).toMatchObject({ exitCode: 0, stderr: '' });
        expect(pathEntries).toContain(nodeDir);
        // Git Bash adds its own directories before the inherited Windows PATH.
        expect(pathEntries.indexOf(inheritedDirectory)).toBeGreaterThan(
          pathEntries.indexOf(nodeDir)
        );
      } finally {
        await getDb()
          .deleteFrom('environment_toolchains')
          .where('userId', '=', context.userId)
          .where('environmentId', '=', LOCAL_ENVIRONMENT_ID)
          .execute();
        removeFixtureDirSync({ role: 'shell-tools', path: toolchainDir });
      }
    }
  );

  it.skipIf(!hasBash)('defaults command execution to the chat workdir', async () => {
    const result = (await executeTool(
      'bash',
      { command: cwdCommand },
      { ...makeContext(), workdir: tmpdir() },
      { enabled: true, parameters: {} }
    )) as { stdout: string };

    expect(result.stdout.trim()).toBe(realpathSync(tmpdir()));
  });

  it.skipIf(!hasBash)('reads an explicit null cwd as absent', async () => {
    const result = (await executeTool(
      'bash',
      { command: cwdCommand, cwd: null },
      { ...makeContext(), workdir: tmpdir() },
      { enabled: true, parameters: {} }
    )) as { stdout: string };

    expect(result.stdout.trim()).toBe(realpathSync(tmpdir()));
  });

  it('rejects a non-string cwd instead of falling back to the chat workdir', async () => {
    await expect(
      executeTool(
        'bash',
        { command: 'pwd', cwd: 42 },
        { ...makeContext(), workdir: tmpdir() },
        { enabled: true, parameters: {} }
      )
    ).rejects.toThrow('Field "cwd" must be a string.');
  });

  it.skipIf(!hasBash)('resolves a relative cwd from the chat workdir', async () => {
    const workdir = mkdtempSync(join(tmpdir(), 'shell-workdir-'));
    try {
      mkdirSync(join(workdir, 'nested'));
      const result = (await executeTool(
        'bash',
        { command: cwdCommand, cwd: 'nested' },
        { ...makeContext(), workdir },
        { enabled: true, parameters: {} }
      )) as { stdout: string };

      expect(result.stdout.trim()).toBe(realpathSync(join(workdir, 'nested')));
    } finally {
      removeFixtureDirSync({ role: 'shell-tools', path: workdir });
    }
  });

  it.skipIf(!hasBash)('rejects a relative cwd when no chat workdir is bound', async () => {
    let threw = false;
    try {
      await executeTool('bash', { command: 'pwd', cwd: 'nested' }, makeContext(), {
        enabled: true,
        parameters: {},
      });
    } catch (error) {
      threw = true;
      expect((error as Error).message).toContain('no working directory is bound to this chat');
    }
    expect(threw).toBe(true);
  });

  it.skipIf(!hasBash)('rejects a cwd outside the chat workdir when restricted', async () => {
    const workdir = mkdtempSync(join(tmpdir(), 'shell-workdir-'));
    try {
      let threw = false;
      try {
        await executeTool(
          'bash',
          { command: 'pwd', cwd: outsideDir },
          {
            ...makeContext(),
            workdir,
            workdirPolicy: { root: workdir, restricted: true },
          },
          { enabled: true, parameters: {} }
        );
      } catch (error) {
        threw = true;
        expect((error as Error).message).toContain('outside the chat working directory');
      }
      expect(threw).toBe(true);
    } finally {
      removeFixtureDirSync({ role: 'shell-tools', path: workdir });
    }
  });

  it.skipIf(!hasBash)('throws when the command argument is missing', async () => {
    let threw = false;
    try {
      await executeTool('bash', {}, makeContext(), { enabled: true, parameters: {} });
    } catch (error) {
      threw = true;
      expect((error as Error).message).toContain('command');
    }
    expect(threw).toBe(true);
  });

  it.skipIf(!hasBash)(
    'throws a timeout error when the command exceeds its budget',
    async () => {
      let threw = false;
      try {
        await executeTool('bash', { command: 'sleep 10' }, makeContext(), {
          enabled: true,
          parameters: {
            timeoutSeconds: 5,
            maxOutputBytes: 10_000,
            allowedEnvVars: [],
            deniedEnvVars: [],
          },
        });
      } catch (error) {
        threw = true;
        expect((error as Error).message.toLowerCase()).toContain('timed out');
      }
      expect(threw).toBe(true);
    },
    15_000
  );

  it.skipIf(!hasBash)(
    'throws an abort error instead of a timeout when cancelled early',
    async () => {
      const controller = new AbortController();
      const workdir = mkdtempSync(join(tmpdir(), 'shell-abort-'));
      const pidFile = join(workdir, 'pid.txt');
      const run = executeTool(
        'bash',
        {
          command: renderShellCommand([
            bunExecutable,
            '-e',
            'await Bun.write("pid.txt", String(process.pid) + "\\n"); await Bun.sleep(10000);',
          ]),
        },
        { ...makeContext({ timeoutSeconds: 30 }), workdir, signal: controller.signal },
        { enabled: true, parameters: { timeoutSeconds: 30 } }
      ).then(
        () => undefined,
        (error: unknown) => error
      );

      try {
        await waitUntil(
          () => existsSync(pidFile) && /^[1-9]\d*\n$/.test(readFileSync(pidFile, 'utf8')),
          `the native child PID file at "${pidFile}"`,
          5_000
        );
        const pid = Number(readFileSync(pidFile, 'utf8').trim());
        expect(Number.isInteger(pid) && pid > 0).toBe(true);
        expect(() => process.kill(pid, 0)).not.toThrow();
        controller.abort();

        const error = await run;
        expect(error).toBeInstanceOf(Error);
        expect((error as Error).name).toBe('AbortError');
        expect((error as Error).message.toLowerCase()).not.toContain('timed out');
        expect(() => process.kill(pid, 0)).toThrow();
      } finally {
        controller.abort();
        await run;
        removeFixtureDirSync({ role: 'shell-tools', path: workdir });
      }
    },
    15_000
  );
});
