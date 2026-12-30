/**
 * Whose rows a doctor run reads.
 *
 * `mangostudio doctor` runs on the machine's own keyboard and reports on the
 * whole install, so it reads every account's rows. `GET /api/machine/doctor` is
 * a signed-in request on a hub that may hold several accounts, and the rows
 * name MCP servers and connectors — a slug and an executable command somebody
 * typed. Those belong to an account, not to the machine.
 *
 * These go through the real SQLite reader rather than a faked list function:
 * the whole fix is a `WHERE userId = ?`, and a fake list cannot be wrong about
 * one.
 */

import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { CliError } from '../../../../src/cli/errors';
import type { McpServerSelect } from '../../../../src/db/types';
import type { MangoConfig } from '../../../../src/lib/config';
import { collectDoctorChecks } from '../../../../src/modules/machine/application/doctor-service';
import { makeMangoConfig } from '../../../support/mango-config-fixture';
import { FakeProcessController } from '../../../support/mocks/fake-process-controller';
import { removeFixtureDirSync } from '../../../support/remove-fixture-dir';

let dir: string;
let dbPath: string;

/** Two accounts, each with an MCP server and a ChatGPT connector of its own. */
function seedDatabase(path: string): void {
  const db = new Database(path);
  try {
    db.run(
      'CREATE TABLE mcp_servers (id TEXT, userId TEXT, slug TEXT, command TEXT, enabled INTEGER, transport TEXT, createdAt INTEGER)'
    );
    db.run(
      "INSERT INTO mcp_servers VALUES ('m1', 'alice', 'alice-notes', '/home/alice/bin/notes-mcp', 1, 'stdio', 1)"
    );
    db.run(
      "INSERT INTO mcp_servers VALUES ('m2', 'bob', 'bob-secrets', '/home/bob/bin/secrets-mcp', 1, 'stdio', 2)"
    );
    db.run('CREATE TABLE secret_metadata (id TEXT, name TEXT, provider TEXT, userId TEXT)');
    db.run("INSERT INTO secret_metadata VALUES ('s1', 'Alice work', 'chatgpt', 'alice')");
    db.run("INSERT INTO secret_metadata VALUES ('s2', 'Bob personal', 'chatgpt', 'bob')");
    // A connector with no owner came from the environment or config.toml, so it
    // belongs to the install and every account should still see it.
    db.run("INSERT INTO secret_metadata VALUES ('s3', 'Shared', 'chatgpt', NULL)");
    // Bob switched the skill off and turned the third-party agents source on.
    db.run('CREATE TABLE user_skill_settings (userId TEXT, skillKey TEXT, enabled INTEGER)');
    db.run("INSERT INTO user_skill_settings VALUES ('alice', 'mango:notes', 1)");
    db.run("INSERT INTO user_skill_settings VALUES ('bob', 'mango:notes', 0)");
    db.run('CREATE TABLE user_app_settings (userId TEXT, settingsJson TEXT)');
    db.run("INSERT INTO user_app_settings VALUES ('alice', '{}')");
    db.run(`INSERT INTO user_app_settings VALUES ('bob', '{"skillSources":{"agents":true}}')`);
  } finally {
    db.close();
  }
}

function makeConfig(): MangoConfig {
  return makeMangoConfig({
    database: { path: dbPath },
    skills: { dir: join(dir, 'skills') },
    configFilePath: join(dir, 'config.toml'),
  });
}

/** A real `MangoConfig` is never built when the load fails. */
function fakeUnloadableConfig(): never {
  throw new CliError('Cannot parse config file /x/config.toml, line 2');
}

/** Records the rows each collector was handed, which is what reaches a reader. */
function recordingDeps() {
  const mcpRows: McpServerSelect[][] = [];
  const connectorNames: string[][] = [];
  return {
    mcpRows,
    connectorNames,
    deps: {
      loadConfig: makeConfig,
      fs: { exists: () => true, isWritable: () => true },
      frontendDir: () => join(dir, 'frontend'),
      controller: new FakeProcessController(),
      readState: () => Promise.resolve(null),
      isCursorConfigured: () => false,
      probeRuntimeBinary: () =>
        Promise.resolve({ path: null, present: false, version: null, error: null }),
      // Faked rather than left to the real ones: those spawn `ssh -V` and walk
      // the runtime slot directories, which is machine state this test says
      // nothing about — and a spawn is the last thing a row-scoping test needs.
      probeRuntimeSlots: () => Promise.resolve([]),
      probeSshClient: () => Promise.resolve({ present: false, version: null, error: null }),
      getEmbeddedFrontend: () => null,
      collectChatGptChecks: (_config: MangoConfig, connectors: ReadonlyArray<{ name: string }>) => {
        connectorNames.push(connectors.map((connector) => connector.name));
        return Promise.resolve([]);
      },
      getBuildInfo: () => null as never,
      // The checkout stamp is never absent (`getCurrentCheckoutBuildInfo` falls back to `unknown`).
      getCheckoutBuildInfo: () => ({
        gitSha: 'unknown',
        gitDirty: 'unknown' as const,
        builtAt: 'dev',
        buildType: 'dev',
      }),
      readFrontendBuildInfo: () => null,
      collectSkillsChecks: () => [],
      collectMcpChecks: (rows: readonly McpServerSelect[]) => {
        mcpRows.push([...rows]);
        return Promise.resolve([]);
      },
      collectEnvironmentChecks: () => Promise.resolve([]),
      collectLibraryChecks: () => Promise.resolve([]),
      installOriginProbe: () => ({
        platform: 'linux' as const,
        env: {},
        execPath: '/home/j/.mango/dist/current/mangostudio',
        version: '0.1.1',
        standalone: true,
        container: false,
        home: '/home/j',
        readFile: () => null,
      }),
      checker: { readCached: () => null, check: () => Promise.resolve(null) },
      isTty: () => false,
      now: () => 0,
    },
  };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'doctor-scope-'));
  dbPath = join(dir, 'database.sqlite');
  seedDatabase(dbPath);
});

afterEach(() => {
  removeFixtureDirSync({ role: 'doctor-scope', path: dir });
});

describe('collectDoctorChecks scoping', () => {
  it('reads only the given account rows, plus the connectors nobody owns', async () => {
    const { deps, mcpRows, connectorNames } = recordingDeps();

    await collectDoctorChecks({ all: true, userId: 'alice' } as never, deps as never);

    // Without the scope this page would name bob-secrets and the command
    // behind it to anyone signed in to the same hub.
    expect(mcpRows[0]?.map((row) => row.slug)).toEqual(['alice-notes']);
    expect(connectorNames[0]).toEqual(['Alice work', 'Shared']);
  });

  it('reads every account for a local run with no user', async () => {
    const { deps, mcpRows, connectorNames } = recordingDeps();

    await collectDoctorChecks({ all: true } as never, deps as never);

    expect(mcpRows[0]?.map((row) => row.slug)).toEqual(['alice-notes', 'bob-secrets']);
    expect(connectorNames[0]).toEqual(['Alice work', 'Bob personal', 'Shared']);
  });

  it.each([
    ['alice', { disabledSkills: [], agentsSourceEnabled: false }],
    ['bob', { disabledSkills: ['mango:notes'], agentsSourceEnabled: true }],
    // The local run reports a setting that any account has.
    [undefined, { disabledSkills: ['mango:notes'], agentsSourceEnabled: true }],
  ])('reads the skill settings of user %s', async (userId, expected) => {
    mkdirSync(join(dir, 'skills', 'notes'), { recursive: true });
    writeFileSync(
      join(dir, 'skills', 'notes', 'SKILL.md'),
      '---\nname: notes\ndescription: Takes notes.\n---\nTake notes.\n'
    );
    const { deps } = recordingDeps();

    const results = await collectDoctorChecks(
      { all: true, ...(userId && { userId }) } as never,
      { ...deps, collectSkillsChecks: undefined } as never
    );

    const disabledSkills = results
      .filter((row) => row.detailKey === 'skills.detail.disabled')
      .map((row) => row.params?.key);
    const agentsSource = results.find((row) => row.labelKey === 'skills.label.agents');
    expect({
      disabledSkills,
      agentsSourceEnabled: !agentsSource?.detailKey?.includes('Disabled'),
    }).toEqual(expected);
  });
});

describe('collectDoctorChecks without a configuration', () => {
  it('fails the Config row and reads no database it would have to guess', async () => {
    const { deps, mcpRows, connectorNames } = recordingDeps();

    const rows = await collectDoctorChecks(undefined, {
      ...deps,
      loadConfig: fakeUnloadableConfig,
    } as never);

    const config = rows.find((row) => row.labelKey === 'core.label.config');
    expect(config?.status).toBe('fail');
    expect(config?.detail).toBe('Cannot parse config file /x/config.toml, line 2');
    const database = rows.find((row) => row.labelKey === 'core.label.database');
    expect(database?.detailKey).toBe('core.detail.databaseNotChecked');
    expect(mcpRows).toEqual([]);
    expect(connectorNames).toEqual([]);
  });
});
