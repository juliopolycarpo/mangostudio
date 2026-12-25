import { describe, expect, it } from 'bun:test';

import {
  planUpgrade,
  upgradeCommandFor,
} from '../../../../src/modules/updates/domain/upgrade-plan';

const linux = { platform: 'linux' as const };
const windows = { platform: 'win32' as const };

describe('planUpgrade', () => {
  it('lets a self-managed install upgrade itself on every channel', () => {
    expect(planUpgrade('self-managed', { channel: 'stable' }, linux)).toEqual({ kind: 'self' });
    expect(planUpgrade('self-managed', { channel: 'canary', sha: 'abc1234' }, linux)).toEqual({
      kind: 'self',
    });
  });

  it('spells the npm family by manager and channel', () => {
    expect(planUpgrade('bun', { channel: 'stable' }, linux)).toMatchObject({
      kind: 'delegate',
      command: 'bun add -g mangostudio@latest',
    });
    expect(planUpgrade('pnpm', { channel: 'canary' }, linux)).toMatchObject({
      command: 'pnpm add -g mangostudio@canary',
    });
    expect(
      planUpgrade(
        'npm',
        { channel: 'canary', sha: 'abc1234', version: '0.1.2-canary.abc1234' },
        linux
      )
    ).toMatchObject({ argv: ['npm', 'install', '-g', 'mangostudio@0.1.2-canary.abc1234'] });
  });

  it('refuses a bare sha for the npm family rather than installing the rolling canary', () => {
    // `upgrade --canary abcdef1234567890 --yes` used to run
    // `npm install -g mangostudio@canary`: the user asks for one commit and
    // gets whatever the dist-tag points at. npm publishes a canary as
    // `<root>-canary.<sha7>` and the root belongs to the requested commit,
    // not to this build, so there is nothing here that can resolve it.
    for (const manager of ['npm', 'bun', 'pnpm'] as const) {
      const plan = planUpgrade(manager, { channel: 'canary', sha: 'abcdef1234567890' }, linux);

      expect(plan).toMatchObject({
        kind: 'refused',
        reason: 'channel-unsupported',
        command:
          manager === 'bun'
            ? 'bun info mangostudio versions'
            : `${manager} view mangostudio versions --json`,
      });
      expect(plan.kind === 'refused' && plan.message).toContain('ends in abcdef1');
      expect(plan.kind === 'refused' && plan.message).not.toContain('installer');
    }
  });

  it('still delegates a sha request once the exact published version is known', () => {
    expect(
      planUpgrade(
        'npm',
        { channel: 'canary', sha: 'abcdef1234567890', version: '0.1.2-canary.abcdef1' },
        linux
      )
    ).toMatchObject({ argv: ['npm', 'install', '-g', 'mangostudio@0.1.2-canary.abcdef1'] });
  });

  it('passes a pinned version to cargo, which supports one', () => {
    // `cargo install mangostudio --locked` picks the latest, so a request to
    // recover or downgrade to 0.1.0 silently installed something else.
    expect(planUpgrade('cargo', { channel: 'stable', version: '0.1.0' }, linux)).toMatchObject({
      argv: ['cargo', 'install', 'mangostudio', '--version', '0.1.0', '--locked'],
    });
  });

  it('refuses a pinned version for Homebrew and Scoop, which cannot take one', () => {
    // Both used to drop `request.version` on the floor and upgrade to
    // whatever their tap or bucket publishes.
    const brew = planUpgrade('homebrew', { channel: 'stable', version: '0.1.0' }, linux);
    expect(brew).toMatchObject({ kind: 'refused', reason: 'channel-unsupported' });
    expect(brew.kind === 'refused' && brew.message).toContain('exact version');
    expect(brew.kind === 'refused' && brew.command).toEndWith(
      'install.sh | bash -s -- --version 0.1.0'
    );

    const scoop = planUpgrade('scoop', { channel: 'stable', version: '0.1.0' }, windows);
    expect(scoop).toMatchObject({ kind: 'refused', reason: 'channel-unsupported' });
    expect(scoop.kind === 'refused' && scoop.message).toContain('exact version');
    expect(scoop.kind === 'refused' && scoop.command).toEndWith('install.ps1))) -Version 0.1.0');
  });

  it('refuses canary for Homebrew and Scoop and names the shell installer', () => {
    const brew = planUpgrade('homebrew', { channel: 'canary' }, linux);
    expect(brew).toMatchObject({ kind: 'refused', reason: 'channel-unsupported' });
    expect(brew.kind === 'refused' && brew.command).toContain('install.sh | bash -s -- --canary');
    expect(planUpgrade('homebrew', { channel: 'stable' }, linux)).toMatchObject({
      command: 'brew upgrade mangostudio',
    });

    const scoop = planUpgrade('scoop', { channel: 'canary' }, windows);
    expect(scoop.kind === 'refused' && scoop.command).toContain('install.ps1))) -Canary');
    expect(planUpgrade('scoop', { channel: 'stable' }, windows)).toMatchObject({
      command: 'scoop update mangostudio',
    });
  });

  it('refuses canary for cargo, which has no published canary crate, and names the shell installer', () => {
    // crates.io canaries are no longer published; the `<root>-canary` crate that
    // exists is a frozen pre-2026-09-16 release, so delegating to it installs a
    // stale launcher or fails to resolve.
    for (const { request, flags } of [
      { request: { channel: 'canary' }, flags: '--canary' },
      {
        request: { channel: 'canary', version: '0.1.2-canary.abc1234' },
        flags: '--version 0.1.2-canary.abc1234',
      },
      // What `--version <canary>` sends: the CLI files every pin under stable.
      {
        request: { channel: 'stable', version: 'v0.1.2-canary.abc1234' },
        flags: '--version 0.1.2-canary.abc1234',
      },
      { request: { channel: 'canary', sha: 'abc1234' }, flags: '--canary' },
    ] as const) {
      const plan = planUpgrade('cargo', request, linux);
      expect(plan).toMatchObject({ kind: 'refused', reason: 'channel-unsupported' });
      expect(plan.kind === 'refused' && plan.command).toEndWith(`install.sh | bash -s -- ${flags}`);
    }
    expect(planUpgrade('cargo', { channel: 'stable' }, linux)).toMatchObject({
      command: 'cargo install mangostudio --locked',
    });
  });

  it('says how to reach a commit wherever the printed installer cannot take one', () => {
    for (const manager of ['homebrew', 'scoop', 'cargo', 'unknown'] as const) {
      const plan = planUpgrade(manager, { channel: 'canary', sha: 'abc1234' }, linux);
      expect(plan.kind === 'refused' && plan.message).toContain(
        'from that install, "mangostudio upgrade --canary abc1234" installs the commit'
      );
    }
  });

  it('names versions without the leading v, which no registry publishes', () => {
    expect(planUpgrade('cargo', { channel: 'stable', version: 'v0.1.0' }, linux)).toMatchObject({
      command: 'cargo install mangostudio --version 0.1.0 --locked',
    });
    expect(planUpgrade('docker', { channel: 'stable', version: 'v0.1.2' }, linux)).toMatchObject({
      command: 'docker pull ghcr.io/juliopolycarpo/mangostudio:0.1.2',
    });
  });

  it('never prints a Docker canary tag, since those images are no longer published', () => {
    // `:canary` is a frozen build older than `latest`, and no tag was ever
    // published as `<root>-canary.<sha>`.
    for (const { request, command } of [
      { request: { channel: 'canary' }, command: 'npm install -g mangostudio@canary' },
      {
        request: { channel: 'canary', sha: 'abcdef1234567890' },
        command: 'npm view mangostudio versions --json',
      },
      {
        request: { channel: 'stable', version: '0.1.2-canary.abc1234' },
        command: 'npm install -g mangostudio@0.1.2-canary.abc1234',
      },
    ] as const) {
      expect(planUpgrade('docker', request, linux)).toMatchObject({
        kind: 'refused',
        reason: 'container',
        command,
      });
    }
  });

  it('turns docker and source into the command that replaces them', () => {
    expect(planUpgrade('docker', { channel: 'stable' }, linux)).toMatchObject({
      kind: 'refused',
      reason: 'container',
      command: 'docker pull ghcr.io/juliopolycarpo/mangostudio:latest',
    });
    expect(planUpgrade('docker', { channel: 'stable', version: '0.1.2' }, linux)).toMatchObject({
      command: 'docker pull ghcr.io/juliopolycarpo/mangostudio:0.1.2',
    });
    expect(planUpgrade('source', { channel: 'stable' }, linux)).toMatchObject({
      reason: 'source-checkout',
      command: 'git pull && bun run build',
    });
  });

  it('refuses an unknown origin with the installer for the platform', () => {
    const plan = planUpgrade('unknown', { channel: 'stable' }, windows);
    expect(plan).toMatchObject({ kind: 'refused', reason: 'unknown-origin' });
    expect(plan.kind === 'refused' && plan.command).toContain('irm https://github.com/');
  });
});

describe('upgradeCommandFor', () => {
  it('names the hub command for self-managed installs and the plan command otherwise', () => {
    expect(upgradeCommandFor({ kind: 'self' }, 'stable')).toBe('mangostudio upgrade');
    expect(upgradeCommandFor({ kind: 'self' }, 'canary')).toBe('mangostudio upgrade --canary');
    expect(upgradeCommandFor(planUpgrade('bun', { channel: 'stable' }, linux), 'stable')).toBe(
      'bun add -g mangostudio@latest'
    );
  });
});
