import { describe, expect, it } from 'bun:test';

import {
  assertValidPort,
  DEFAULT_LOG_LINES,
  parseDoctorArgs,
  parseKillServerArgs,
  parseLogsArgs,
  parseServeArgs,
  parseServiceArgs,
  parseSetupArgs,
  parseStatusArgs,
  parseUpgradeArgs,
} from '../../../src/cli/args';
import { CliError } from '../../../src/cli/errors';

describe('parseServeArgs', () => {
  it('defaults to no host, no port, and not detached', () => {
    expect(parseServeArgs([])).toEqual({ host: undefined, port: undefined, detached: false });
  });

  it('parses a positional port', () => {
    expect(parseServeArgs(['3000'])).toEqual({ host: undefined, port: 3000, detached: false });
  });

  it('parses a positional host', () => {
    expect(parseServeArgs(['127.0.0.1'])).toEqual({
      host: '127.0.0.1',
      port: undefined,
      detached: false,
    });
    expect(parseServeArgs(['localhost'])).toEqual({
      host: 'localhost',
      port: undefined,
      detached: false,
    });
  });

  it('parses -d and --detach', () => {
    expect(parseServeArgs(['-d'])).toEqual({ host: undefined, port: undefined, detached: true });
    expect(parseServeArgs(['--detach'])).toEqual({
      host: undefined,
      port: undefined,
      detached: true,
    });
  });

  it('parses the target and flag in either order', () => {
    expect(parseServeArgs(['3000', '-d'])).toEqual({ host: undefined, port: 3000, detached: true });
    expect(parseServeArgs(['-d', '127.0.0.1'])).toEqual({
      host: '127.0.0.1',
      port: undefined,
      detached: true,
    });
  });

  it('parses host:port targets', () => {
    expect(parseServeArgs(['127.0.0.1:3023', '-d'])).toEqual({
      host: '127.0.0.1',
      port: 3023,
      detached: true,
    });
    expect(parseServeArgs(['localhost:3023', '-d'])).toEqual({
      host: 'localhost',
      port: 3023,
      detached: true,
    });
    expect(parseServeArgs(['192.168.0.23:3023', '-d'])).toEqual({
      host: '192.168.0.23',
      port: 3023,
      detached: true,
    });
  });

  it('normalizes host aliases', () => {
    expect(parseServeArgs(['lan:3023', '-d'])).toEqual({
      host: '0.0.0.0',
      port: 3023,
      detached: true,
    });
    expect(parseServeArgs(['all'])).toEqual({ host: '0.0.0.0', port: undefined, detached: false });
    expect(parseServeArgs(['any'])).toEqual({ host: '0.0.0.0', port: undefined, detached: false });
    expect(parseServeArgs(['public'])).toEqual({
      host: '0.0.0.0',
      port: undefined,
      detached: false,
    });
    expect(parseServeArgs(['local'])).toEqual({
      host: '127.0.0.1',
      port: undefined,
      detached: false,
    });
  });

  it.each([
    ['[::]', '::', undefined],
    ['::', '::', undefined],
    ['::1', '::1', undefined],
    ['[::1]:4555', '::1', 4555],
    ['[fd00::5]', 'fd00::5', undefined],
  ])('parses the IPv6 target %s', (target, host, port) => {
    expect(parseServeArgs([target])).toEqual({ host, port, detached: false });
  });

  it.each(['[localhost]', '[::1]4555', '[::1]:', '[::1', ':::3001', 'fd00::5:abcde'])(
    'refuses the IPv6 target %s',
    (target) => {
      expect(() => parseServeArgs([target])).toThrow(CliError);
    }
  );

  it('rejects an unknown option', () => {
    expect(() => parseServeArgs(['--bogus'])).toThrow(CliError);
  });

  it('rejects a non-numeric port', () => {
    expect(() => parseServeArgs(['localhost:abc'])).toThrow(CliError);
  });

  it('rejects non-decimal numeric forms instead of silently coercing them', () => {
    expect(() => parseServeArgs(['0x10'])).toThrow(CliError);
    expect(() => parseServeArgs(['1e3'])).toThrow(CliError);
    expect(() => parseServeArgs(['3.5'])).toThrow(CliError);
    expect(() => parseServeArgs([' 3000 '])).toThrow(CliError);
    expect(() => parseServeArgs(['localhost:0x10'])).toThrow(CliError);
    expect(() => parseServeArgs(['localhost:1e3'])).toThrow(CliError);
    expect(() => parseServeArgs(['localhost:3.5'])).toThrow(CliError);
    expect(() => parseServeArgs(['localhost: 3000 '])).toThrow(CliError);
  });

  it('rejects a second positional argument', () => {
    expect(() => parseServeArgs(['3000', '4000'])).toThrow(CliError);
  });

  it('rejects invalid hosts', () => {
    expect(() => parseServeArgs(['999.1.1.1'])).toThrow(CliError);
    expect(() => parseServeArgs(['bad host'])).toThrow(CliError);
    expect(() => parseServeArgs(['host:'])).toThrow(CliError);
    expect(() => parseServeArgs([':3000'])).toThrow(CliError);
  });

  it('rejects an out-of-range port', () => {
    expect(() => parseServeArgs(['0'])).toThrow(CliError);
    expect(() => parseServeArgs(['99999'])).toThrow(CliError);
  });
});

describe('parseDoctorArgs', () => {
  it('defaults to no flags', () => {
    expect(parseDoctorArgs([])).toEqual({
      all: false,
      chatgptRefresh: false,
      probe: false,
      envOnly: false,
      libraryOnly: false,
      json: false,
    });
  });

  it('parses --all, --chatgpt-refresh, and --probe', () => {
    expect(parseDoctorArgs(['--all'])).toEqual({
      all: true,
      chatgptRefresh: false,
      probe: false,
      envOnly: false,
      libraryOnly: false,
      json: false,
    });
    expect(parseDoctorArgs(['--chatgpt-refresh'])).toEqual({
      all: false,
      chatgptRefresh: true,
      probe: false,
      envOnly: false,
      libraryOnly: false,
      json: false,
    });
    expect(parseDoctorArgs(['--probe'])).toEqual({
      all: false,
      chatgptRefresh: false,
      probe: true,
      envOnly: false,
      libraryOnly: false,
      json: false,
    });
    expect(parseDoctorArgs(['--all', '--chatgpt-refresh', '--probe'])).toEqual({
      all: true,
      chatgptRefresh: true,
      probe: true,
      envOnly: false,
      libraryOnly: false,
      json: false,
    });
  });

  it('parses --env, --library, and --json', () => {
    expect(parseDoctorArgs(['--env', '--json'])).toEqual({
      all: false,
      chatgptRefresh: false,
      probe: false,
      envOnly: true,
      libraryOnly: false,
      json: true,
    });
  });

  it('rejects unknown options', () => {
    expect(() => parseDoctorArgs(['--bogus'])).toThrow(CliError);
  });

  // Removed with the MangoStudio-owned Cursor provider it probed. Asserted
  // rather than assumed: a silently accepted no-op flag would read as a probe
  // that ran and passed.
  it('rejects the removed --cursor-probe flag', () => {
    expect(() => parseDoctorArgs(['--cursor-probe'])).toThrow(CliError);
  });
});

describe('assertValidPort', () => {
  it('accepts the boundary ports', () => {
    expect(() => assertValidPort(1)).not.toThrow();
    expect(() => assertValidPort(65_535)).not.toThrow();
  });

  it('rejects ports outside the range', () => {
    expect(() => assertValidPort(0)).toThrow(CliError);
    expect(() => assertValidPort(65_536)).toThrow(CliError);
  });
});

describe('parseStatusArgs', () => {
  it('accepts --json and nothing else', () => {
    expect(parseStatusArgs([])).toEqual({ json: false });
    expect(parseStatusArgs(['--json'])).toEqual({ json: true });
    expect(() => parseStatusArgs(['--verbose'])).toThrow('Unknown option for status: --verbose');
    expect(() => parseStatusArgs(['toString'])).toThrow('Unknown option for status: toString');
  });
});

describe('parseKillServerArgs', () => {
  it('accepts --force and nothing else', () => {
    expect(parseKillServerArgs([])).toEqual({ force: false });
    expect(parseKillServerArgs(['--force'])).toEqual({ force: true });
    expect(() => parseKillServerArgs(['--now'])).toThrow('Unknown option for killserver: --now');
  });
});

describe('parseServiceArgs', () => {
  it('requires a known action', () => {
    expect(() => parseServiceArgs([])).toThrow(/Missing service action/);
    expect(() => parseServiceArgs(['enable'])).toThrow(/Unknown service action: enable/);
  });

  it('parses each action with an optional --json', () => {
    expect(parseServiceArgs(['status', '--json'])).toEqual({
      action: 'status',
      host: undefined,
      port: undefined,
      json: true,
    });
    expect(parseServiceArgs(['restart'])).toEqual({
      action: 'restart',
      host: undefined,
      port: undefined,
      json: false,
    });
  });

  it('accepts a bind target for install only', () => {
    expect(parseServiceArgs(['install', 'lan:3000'])).toEqual({
      action: 'install',
      host: '0.0.0.0',
      port: 3000,
      json: false,
    });
    expect(() => parseServiceArgs(['install', '3000', '3001'])).toThrow(/Unexpected argument/);
    expect(() => parseServiceArgs(['stop', '3000'])).toThrow(
      /Unexpected argument for service stop/
    );
    expect(() => parseServiceArgs(['install', '--now'])).toThrow(/Unknown option for service/);
  });
});

describe('parseLogsArgs', () => {
  it('defaults to a bounded tail without following', () => {
    expect(parseLogsArgs([])).toEqual({ follow: false, lines: DEFAULT_LOG_LINES });
  });

  it('parses follow and a line count', () => {
    expect(parseLogsArgs(['-f', '-n', '50'])).toEqual({ follow: true, lines: 50 });
    expect(parseLogsArgs(['--lines', '5', '--follow'])).toEqual({ follow: true, lines: 5 });
  });

  it('rejects a missing, non-numeric, or out-of-range count', () => {
    expect(() => parseLogsArgs(['-n'])).toThrow(/Expected a line count/);
    expect(() => parseLogsArgs(['-n', 'ten'])).toThrow(/Expected a line count/);
    expect(() => parseLogsArgs(['-n', '0'])).toThrow(/out of range/);
    expect(() => parseLogsArgs(['--tail'])).toThrow(/Unknown option for logs/);
  });
});

describe('parseUpgradeArgs', () => {
  it('defaults to a plain upgrade with every flag off', () => {
    expect(parseUpgradeArgs([])).toEqual({
      check: false,
      yes: false,
      rollback: false,
      noRestart: false,
      json: false,
    });
  });

  it('parses --check, --yes, --no-restart, and --json independently', () => {
    expect(parseUpgradeArgs(['--check', '--yes', '--no-restart', '--json'])).toEqual({
      check: true,
      yes: true,
      rollback: false,
      noRestart: true,
      json: true,
    });
  });

  it('parses --rollback', () => {
    expect(parseUpgradeArgs(['--rollback'])).toMatchObject({ rollback: true });
  });

  it('rejects --rollback --check instead of quietly rolling back for real', () => {
    // `runRollback` never reads args.check, so the pair used to perform the
    // rollback — moving the pointer and restarting the hub — under a flag
    // that means "resolve and report, change nothing" everywhere else.
    expect(() => parseUpgradeArgs(['--rollback', '--check', '--yes'])).toThrow(
      'upgrade --rollback has nothing to preview; drop --check to roll back.'
    );
  });

  it('parses --canary with an optional trailing sha', () => {
    expect(parseUpgradeArgs(['--canary'])).toMatchObject({ channel: 'canary' });
    expect(parseUpgradeArgs(['--canary', 'abc1234'])).toMatchObject({
      channel: 'canary',
      sha: 'abc1234',
    });
  });

  it('does not swallow the next flag as a sha when it is not hex', () => {
    expect(parseUpgradeArgs(['--canary', '--json'])).toEqual({
      check: false,
      yes: false,
      rollback: false,
      noRestart: false,
      json: true,
      channel: 'canary',
    });
  });

  it('lowercases a mixed-case sha', () => {
    expect(parseUpgradeArgs(['--canary', 'ABC1234'])).toMatchObject({ sha: 'abc1234' });
  });

  it('parses --version, which implies the stable channel', () => {
    expect(parseUpgradeArgs(['--version', '0.1.2'])).toMatchObject({
      channel: 'stable',
      version: '0.1.2',
    });
  });

  it('rejects a missing value for --version', () => {
    expect(() => parseUpgradeArgs(['--version'])).toThrow(/Missing value for upgrade --version/);
    expect(() => parseUpgradeArgs(['--version', '--yes'])).toThrow(
      /Missing value for upgrade --version/
    );
  });

  it('rejects a --version shaped like a path traversal, naming the value and the expected shape', () => {
    // The engine builds a staging directory name from this value
    // (`.staging-<version>-<pid>`); it must never reach a path join.
    expect(() => parseUpgradeArgs(['--version', '../../evil'])).toThrow(
      /Invalid value for upgrade --version: \.\.\/\.\.\/evil \| expected shape: /
    );
  });

  it('accepts a canary-style version with a source-sha suffix', () => {
    expect(parseUpgradeArgs(['--version', '0.1.0-canary.abc1234'])).toMatchObject({
      version: '0.1.0-canary.abc1234',
    });
  });

  it('rejects more than one channel selector', () => {
    expect(() => parseUpgradeArgs(['--stable', '--canary'])).toThrow(CliError);
    expect(() => parseUpgradeArgs(['--stable', '--canary'])).toThrow(/mutually exclusive/);
    expect(() => parseUpgradeArgs(['--canary', '--version', '0.1.2'])).toThrow(
      /mutually exclusive/
    );
  });

  it('rejects an unknown option', () => {
    expect(() => parseUpgradeArgs(['--bogus'])).toThrow(/Unknown option for upgrade: --bogus/);
  });
});

describe('parseSetupArgs', () => {
  it('opens a browser and leaves the service undecided by default', () => {
    expect(parseSetupArgs([])).toEqual({
      host: undefined,
      port: undefined,
      service: undefined,
      open: true,
    });
  });

  it('reads an explicit answer about the service in both directions', () => {
    expect(parseSetupArgs(['--service']).service).toBe(true);
    expect(parseSetupArgs(['--no-service']).service).toBe(false);
  });

  it('takes the same target spellings serve does', () => {
    expect(parseSetupArgs(['3000'])).toMatchObject({ port: 3000 });
    expect(parseSetupArgs(['lan:8080'])).toMatchObject({ host: '0.0.0.0', port: 8080 });
  });

  it('turns off opening a browser', () => {
    expect(parseSetupArgs(['--no-open']).open).toBe(false);
  });

  it('rejects an unknown option and a second target', () => {
    expect(() => parseSetupArgs(['--nope'])).toThrow(CliError);
    expect(() => parseSetupArgs(['3000', '4000'])).toThrow(CliError);
  });
});
