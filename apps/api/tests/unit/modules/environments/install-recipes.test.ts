import { describe, expect, it } from 'bun:test';
import { lstatSync } from 'node:fs';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

import type { InstallPlatform } from '@mangostudio/shared/environments';
import { AGENT_CLI_DEFINITIONS } from '@mangostudio/shared/environments/detection';

import {
  bunRootOf,
  bunUninstallTarget,
  getInstallRecipe,
  hasInstallRecipeForRuntime,
  INSTALL_RECIPES,
  writesForPlatform,
} from '../../../../src/modules/environments/domain/install-recipes';
import { useFixtureDirs } from '../../../support/remove-fixture-dir';

/**
 * The ids each detection service will answer for. A probe target outside these
 * lists resolves to `null` and publishes nothing, so the recipe would look
 * declared and still leave its surface stale.
 */
const RUNTIME_IDS = ['bun', 'node', 'fnm', 'winget', 'git'];
const VERSION_MANAGER_IDS = ['nvm', 'fnm'];
const AGENT_TARGET_IDS = AGENT_CLI_DEFINITIONS.map((definition) => definition.targetId);

/** A Bun detected under a `.bun` root, one per platform spelling. */
const BUN_POSIX_CONTEXT = {
  platform: 'linux',
  binaryPaths: { bun: '/srv/tools/.bun/bin/bun' },
} as const;
const BUN_WIN32_CONTEXT = {
  platform: 'win32',
  binaryPaths: { bun: 'D:\\tools\\.bun\\bin\\bun.exe' },
} as const;

/** winget's HRESULT for "no applicable update found" (0x8A15002B), signed. */
const WINGET_NO_APPLICABLE_UPGRADE = -1978335189;

function invokesWinget(recipe: (typeof INSTALL_RECIPES)[number]): boolean {
  if (!recipe.argv) return false;
  try {
    const argv = recipe.argv(
      recipe.inputKind === 'none' ? { kind: 'none' } : { kind: 'node-version', version: 'lts' },
      { platform: 'win32', binaryPaths: { winget: 'winget' } }
    );
    return argv[0] === 'winget';
  } catch {
    // Not every recipe can build against a bare `winget` context (some need
    // another tool's path); those never invoke winget.
    return false;
  }
}

describe('install recipes', () => {
  const makeHome = useFixtureDirs('install-recipes');

  it('keeps ids unique, and every recipe carries a timeout and writes', () => {
    expect(new Set(INSTALL_RECIPES.map((recipe) => recipe.id)).size).toBe(INSTALL_RECIPES.length);
    expect(INSTALL_RECIPES.length).toBeGreaterThan(0);
    for (const recipe of INSTALL_RECIPES) {
      expect(recipe.timeoutMs).toBeGreaterThan(0);
      expect(recipe.writes.length).toBeGreaterThan(0);
      expect(recipe.platforms.length).toBeGreaterThan(0);
    }
  });

  it('either runs unattended or names why it cannot', () => {
    expect(INSTALL_RECIPES.length).toBeGreaterThan(0);
    for (const recipe of INSTALL_RECIPES) {
      if (recipe.argv) {
        expect(recipe.unrunnableReason).toBeUndefined();
      } else {
        expect(recipe.unrunnableReason).toBe('vendor-undocumented');
      }
    }
  });

  it('marks every win32 recipe that invokes winget with the "already current" exit code', () => {
    const wingetRecipes = INSTALL_RECIPES.filter(
      (recipe) => recipe.platforms.includes('win32') && invokesWinget(recipe)
    );
    expect(wingetRecipes.length).toBeGreaterThan(0);

    for (const recipe of wingetRecipes) {
      expect(recipe.acceptedExitCodes).toContain(WINGET_NO_APPLICABLE_UPGRADE);
    }
  });

  it('never declares a download for a platform the recipe does not support', () => {
    const downloading = INSTALL_RECIPES.flatMap(({ download, platforms }) =>
      download ? [{ download, platforms }] : []
    );
    expect(downloading.length).toBeGreaterThan(0);

    for (const recipe of downloading) {
      for (const platform of Object.keys(recipe.download) as InstallPlatform[]) {
        expect(recipe.platforms).toContain(platform);
      }
    }
  });

  it('only pairs a powershell interpreter with the win32 entry', () => {
    const downloading = INSTALL_RECIPES.flatMap(({ download, platforms }) =>
      download ? [{ download, platforms }] : []
    );
    expect(downloading.length).toBeGreaterThan(0);

    for (const recipe of downloading) {
      for (const [platform, download] of Object.entries(recipe.download)) {
        if (platform === 'win32') expect(download?.interpreter).toBe('powershell');
        else expect(download?.interpreter).not.toBe('powershell');
      }
    }
  });

  it("ends a downloaded installer's argv where the runtime adds the script path", () => {
    const recipe = getInstallRecipe('bun.install.official');

    expect(recipe.argv?.({ kind: 'none' }, { platform: 'linux', binaryPaths: {} })).toEqual([
      'bash',
    ]);
    expect(recipe.download?.linux?.url).toBe('https://bun.com/install');
  });

  it('runs a win32 downloaded installer through a locked-down powershell -File', () => {
    const recipe = getInstallRecipe('claude.install');

    expect(recipe.argv?.({ kind: 'none' }, { platform: 'win32', binaryPaths: {} })).toEqual([
      'powershell',
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
    ]);
  });

  it('passes validated nvm input as a quoted positional argument, not shell source', () => {
    const install = getInstallRecipe('nvm.node.install');
    const setDefault = getInstallRecipe('nvm.node.set-default');
    const context = { platform: 'linux' as const, binaryPaths: {}, nvmDir: '/home/tester/.nvm' };

    const installArgv = install.argv?.({ kind: 'node-version', version: '22.13.0' }, context);
    const defaultArgv = setDefault.argv?.({ kind: 'node-version', version: 'lts' }, context);

    expect(installArgv).toEqual([
      'bash',
      '-c',
      '. "$NVM_DIR/nvm.sh" && nvm install "$1"',
      'mangostudio-install',
      '22.13.0',
    ]);
    expect(installArgv?.[2]).not.toContain('22.13.0');
    expect(defaultArgv?.at(-1)).toBe('lts/*');
  });

  it("reads nvm.install's pinned digest from its downloaded installer", () => {
    const recipe = getInstallRecipe('nvm.install');
    expect(recipe.download?.linux?.sha256).toBe(
      '066ce4eaf4d78eaa6410433bc9ba58faaba646157cbbed6109153e6c24c5f8a5'
    );
    expect(recipe.download?.linux?.url).toBe(
      'https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.7/install.sh'
    );
  });

  it("pins fnm.install.official's script to a release tag and a SHA-256 digest", () => {
    const recipe = getInstallRecipe('fnm.install.official');
    for (const platform of ['darwin', 'linux'] as const) {
      const download = recipe.download?.[platform];
      expect(download?.url, `${platform} download url`).toBe(
        'https://raw.githubusercontent.com/Schniz/fnm/v1.39.0/.ci/install.sh'
      );
      expect(download?.sha256, `${platform} pinned digest`).toMatch(/^[0-9a-f]{64}$/);
      expect(download?.interpreter).toBe('bash');
    }
    expect(recipe.download?.linux?.sha256).toBe(
      'a732195fcf0e69199a21043b9e987a0240d4b12488850c6b13abf2b3b517b522'
    );
    expect(recipe.download?.win32).toBeUndefined();
  });

  it('is POSIX-only, so winget keeps the one unattended fnm install on win32', () => {
    expect(getInstallRecipe('fnm.install.official').platforms).toEqual(['darwin', 'linux']);
    expect(getInstallRecipe('fnm.install').platforms).toEqual(['win32']);
  });

  it('runs the fnm installer from the prepared file with --skip-shell and an explicit dir', () => {
    const recipe = getInstallRecipe('fnm.install.official');
    const context = { platform: 'linux' as const, binaryPaths: {} };

    const argv = recipe.argv?.({ kind: 'none' }, context) ?? [];

    expect(argv.slice(0, 2)).toEqual(['bash', '-c']);
    // The runtime adds the installer path after $0, so the script reads it as "$1".
    expect(argv.slice(3)).toEqual(['mangostudio-install']);
    const script = argv[2] ?? '';
    expect(script).toContain('exec bash "$1"');
    expect(script).toContain('--skip-shell');
    expect(script).toContain('--install-dir "$dir"');
    expect(script).toContain('--release v1.39.0');
    // Without it the script hands macOS to Homebrew and fnm lands outside its root.
    expect(script).toContain('--force-install');
    // The dirs are the detector's candidate ladder, not XDG_DATA_HOME.
    expect(script).not.toContain('XDG_DATA_HOME');
  });

  it.skipIf(process.platform === 'win32').each([
    { name: 'its default for a first install', folders: [], expected: '.local/share/fnm' },
    { name: 'an older folder in use', folders: ['.fnm'], expected: '.fnm' },
    {
      name: 'the older macOS folder in use',
      folders: ['Library/Application Support/fnm'],
      expected: 'Library/Application Support/fnm',
    },
    {
      name: 'the default over an older folder, as fnm does',
      folders: ['.fnm', '.local/share/fnm'],
      expected: '.local/share/fnm',
    },
    { name: 'FNM_DIR over all', folders: ['.fnm'], fnmDir: '/opt/fnm', expected: '/opt/fnm' },
  ])('installs fnm into $name', async ({ folders, fnmDir = '', expected }) => {
    const home = makeHome();
    for (const folder of folders) await mkdir(join(home, folder), { recursive: true });
    const installer = join(home, 'installer.sh');
    await writeFile(installer, 'shift $(($# - 1)); printf "%s" "$1"');
    const argv = getInstallRecipe('fnm.install.official').argv?.(
      { kind: 'none' },
      { platform: 'linux', binaryPaths: {} }
    );

    const { stdout, stderr } = Bun.spawnSync([...(argv ?? []), installer], {
      env: { PATH: process.env.PATH, HOME: home, FNM_DIR: fnmDir },
    });

    expect(stderr.toString()).toBe('');
    expect(stdout.toString()).toBe(resolve(home, expected));
  });

  it('copies the fnm install as a tagged, shell-untouching command', () => {
    expect(getInstallRecipe('fnm.install.official').copyCommand({ kind: 'none' }, 'linux')).toBe(
      'curl -fsSL https://raw.githubusercontent.com/Schniz/fnm/v1.39.0/.ci/install.sh | bash -s -- --skip-shell --release v1.39.0'
    );
  });

  it('calls fnm by its resolved absolute path, never `fnm use`', () => {
    const install = getInstallRecipe('fnm.node.install');
    const setDefault = getInstallRecipe('fnm.node.set-default');
    const context = { platform: 'win32' as const, binaryPaths: { fnm: 'C:\\fnm\\fnm.exe' } };

    const installArgv = install.argv?.({ kind: 'node-version', version: 'lts' }, context);
    const defaultArgv = setDefault.argv?.({ kind: 'node-version', version: 'lts' }, context);

    expect(installArgv).toEqual(['C:\\fnm\\fnm.exe', 'install', '--lts']);
    expect(defaultArgv).toEqual(['C:\\fnm\\fnm.exe', 'default', 'lts-latest']);
    for (const recipe of [install, setDefault]) {
      const argv = recipe.argv?.({ kind: 'node-version', version: 'lts' }, context) ?? [];
      expect(argv).not.toContain('use');
    }
    expect(setDefault.copyCommand({ kind: 'node-version', version: 'lts' }, 'win32')).toBe(
      'fnm default lts-latest'
    );
  });

  it('declares at least one probe target per recipe', () => {
    // A recipe whose completion re-probes nothing leaves the surface it changed
    // showing pre-install state until the next lazy read. The non-empty tuple
    // type already rejects `[]`, so this stands guard on the type being
    // loosened rather than on any value the catalog can hold today.
    expect(INSTALL_RECIPES.length).toBeGreaterThan(0);
    for (const recipe of INSTALL_RECIPES) {
      expect(recipe.probe.length).toBeGreaterThan(0);
    }
  });

  it('names a probe target that the detection services can actually answer', () => {
    expect(INSTALL_RECIPES.length).toBeGreaterThan(0);
    for (const recipe of INSTALL_RECIPES) {
      expect(recipe.probe.length, recipe.id).toBeGreaterThan(0);
      for (const target of recipe.probe) {
        if (target.kind === 'runtime') expect(RUNTIME_IDS).toContain(target.runtimeId);
        else if (target.kind === 'version-manager') {
          expect(VERSION_MANAGER_IDS).toContain(target.versionManagerId);
        } else expect(AGENT_TARGET_IDS).toContain(target.targetId);
      }
    }
  });

  /**
   * The frontend's chain resolution satisfies a missing requirement with the
   * first catalog entry that installs it unattended. That `find` is only
   * unambiguous while at most one recipe per runtime qualifies on a platform: a
   * second one would make which prerequisite runs depend on array order, with
   * nothing failing loudly. Asserted here because the catalog is where the
   * ambiguity would be introduced.
   */
  it('offers at most one unattended install per runtime on a platform', () => {
    for (const platform of ['darwin', 'linux', 'win32'] as const) {
      const runtimeIds = INSTALL_RECIPES.filter(
        (recipe) =>
          recipe.action === 'install' &&
          recipe.inputKind === 'none' &&
          recipe.platforms.includes(platform)
      ).map((recipe) => recipe.runtimeId);
      expect(new Set(runtimeIds).size).toBe(runtimeIds.length);
    }
  });

  it('marks runtime and agent targets installable when a platform recipe exists', () => {
    expect(hasInstallRecipeForRuntime('bun', 'linux')).toBe(true);
    expect(hasInstallRecipeForRuntime('claude', 'darwin')).toBe(true);
    expect(hasInstallRecipeForRuntime('mangostudio', 'linux')).toBe(false);
    expect(hasInstallRecipeForRuntime('bun', 'win32')).toBe(true);
    expect(hasInstallRecipeForRuntime('node', 'win32')).toBe(true);
  });

  it('exposes the winget-driven node install', () => {
    const recipe = getInstallRecipe('winget.node.install');
    expect(recipe.platforms).toEqual(['win32']);
    expect(
      recipe.argv?.({ kind: 'none' }, { platform: 'win32', binaryPaths: { winget: 'winget' } })
    ).toEqual([
      'winget',
      'install',
      '--id',
      'OpenJS.NodeJS.LTS',
      '--exact',
      '--silent',
      '--accept-package-agreements',
      '--accept-source-agreements',
      '--disable-interactivity',
    ]);
  });

  // `$BUN_INSTALL` is a prefix, not the Bun directory — detection joins `bin`
  // onto it — so expanding it here would aim `rm -rf` at whatever it points
  // to. `BUN_INSTALL=/usr/local` would delete that whole tree. The command
  // deletes the default root and nothing else, and proves it is a Bun root
  // first rather than removing a directory it cannot vouch for.
  it('never expands $BUN_INSTALL into the directory it deletes', () => {
    const recipe = getInstallRecipe('bun.uninstall');

    const posix = recipe.argv?.({ kind: 'none' }, BUN_POSIX_CONTEXT);
    const win32 = recipe.argv?.({ kind: 'none' }, BUN_WIN32_CONTEXT);

    expect(posix?.at(-1)).not.toContain('BUN_INSTALL');
    expect(win32?.at(-1)).not.toContain('BUN_INSTALL');
    expect(recipe.writes).not.toContain('$BUN_INSTALL');
  });

  it('removes the root of the detected Bun, not a hard-coded home path', () => {
    const recipe = getInstallRecipe('bun.uninstall');

    const posix = recipe.argv?.({ kind: 'none' }, BUN_POSIX_CONTEXT);
    const win32 = recipe.argv?.({ kind: 'none' }, BUN_WIN32_CONTEXT);

    expect(posix?.at(-1)).toContain('root=/srv/tools/.bun\n');
    expect(win32?.at(-1)).toContain("$root = 'D:\\tools\\.bun'");
  });

  // A root that is not literally `.bun` is never vouched for: a package-manager
  // Bun has a `bin/bun` whose parent holds other tools. The recipe refuses
  // when it runs instead of throwing, so the card can still preview it.
  it.each([
    ['linux', '/usr/local/bin/bun'],
    ['linux', '/opt/homebrew/bin/bun'],
    ['linux', '/home/me/.bun-old/bin/bun'],
    ['linux', 'bun'],
    ['win32', 'C:\\Program Files\\Bun\\bin\\bun.exe'],
    ['win32', 'C:\\tools\\notbun\\bin\\bun.exe'],
  ] as const)(
    'refuses to remove the root of a Bun detected at %s %s, outside a .bun directory',
    (platform, binary) => {
      const recipe = getInstallRecipe('bun.uninstall');

      const argv = recipe.argv?.({ kind: 'none' }, { platform, binaryPaths: { bun: binary } });

      const script = argv?.at(-1) ?? '';
      expect(script, `${platform} uninstall script for ${binary}`).toContain('refusing to remove');
      expect(script, `${platform} uninstall script for ${binary}`).toContain('exit 1');
      expect(script, `${platform} uninstall script for ${binary}`).not.toMatch(
        /rm -rf|uninstall\.ps1"/
      );
    }
  );

  it('reads the Bun root with the separators the target platform uses', () => {
    expect(bunRootOf('/home/me/.bun/bin/bun')).toBe('/home/me/.bun');
    expect(bunRootOf('C:\\Users\\me\\.bun\\bin\\bun.exe')).toBe('C:\\Users\\me\\.bun');
    expect(bunRootOf('/home/me/.bun/bin/node')).toBeNull();
    expect(bunRootOf('/usr/local/bin/bun')).toBeNull();
  });

  it('resolves the uninstall target the argv acts on, and the recipe exposes it', () => {
    expect(getInstallRecipe('bun.uninstall').uninstallTarget).toBe(bunUninstallTarget);
    expect(bunUninstallTarget(BUN_POSIX_CONTEXT)).toEqual({
      detectedPath: '/srv/tools/.bun/bin/bun',
      root: '/srv/tools/.bun',
      removable: true,
    });
    expect(
      bunUninstallTarget({ platform: 'linux', binaryPaths: { bun: '/usr/local/bin/bun' } })
    ).toEqual({
      detectedPath: '/usr/local/bin/bun',
      root: null,
      removable: false,
    });
  });

  it('refuses to remove a default root that does not hold a Bun binary', () => {
    const recipe = getInstallRecipe('bun.uninstall');

    const posix = recipe.argv?.({ kind: 'none' }, BUN_POSIX_CONTEXT);
    expect(posix?.at(-1)).toContain('[ -x "$root/bin/bun" ]');
    expect(posix?.at(-1)).toContain('exit 1');

    const win32 = recipe.argv?.({ kind: 'none' }, BUN_WIN32_CONTEXT);
    expect(win32?.at(-1)).toContain('Test-Path -LiteralPath "$root\\uninstall.ps1"');
    expect(win32?.at(-1)).toContain('exit 1');
    // PowerShell reads a bare `$name:` as a drive-qualified variable and
    // refuses to compile the whole script, so an ordinary variable followed by
    // a colon has to be written `${name}:`. The real scopes (`$env:` and
    // friends) are the only legitimate spelling. Verified against a real 5.1
    // host: undelimited, this recipe is a parser error on every Windows
    // machine, not just on the refusal path — and a substring assertion alone
    // never sees it.
    expect(win32?.at(-1)).not.toMatch(
      /\$(?!(?:env|script|global|local|using|private):)[A-Za-z_][A-Za-z0-9_]*:/
    );
  });

  // `writes` is load-bearing twice over: the confirm dialog interpolates it as
  // the paths that will be removed, and the card reads it to decide whether
  // the effective installation is one this recipe owns. A path the argv
  // deletes but does not declare understates the delete and hides the
  // installation from its own uninstall.
  it('declares every home path its uninstall argv removes', () => {
    // A recipe that resolves its target from a detected binary removes a
    // literal path, covered by its own tests above.
    const uninstalls = INSTALL_RECIPES.filter(
      (recipe) => recipe.action === 'uninstall' && recipe.argv && recipe.requires.length === 0
    );
    expect(uninstalls.length).toBeGreaterThan(0);

    for (const recipe of uninstalls) {
      const script =
        recipe.argv?.({ kind: 'none' }, { platform: 'linux', binaryPaths: {} })?.at(-1) ?? '';
      const removed = new Set([...script.matchAll(/\$HOME\/[A-Za-z0-9._/-]+/g)].map(([m]) => m));
      expect(removed.size).toBeGreaterThan(0);
      for (const path of removed) {
        expect(recipe.writes).toContain(path);
      }
    }
  });

  // Regression: a cross-platform recipe declares both spellings in one list,
  // and the uninstall confirmation reads that list back verbatim as "this
  // removes …". A Windows path in a Linux delete dialog names a file that
  // does not exist.
  describe('writesForPlatform', () => {
    it('drops the Windows spellings on a POSIX target', () => {
      const writes = writesForPlatform(getInstallRecipe('claude.uninstall').writes, 'linux');
      expect(writes).toEqual(['$HOME/.local/bin/claude', '$HOME/.local/share/claude']);
    });

    it('drops the POSIX spellings on a win32 target', () => {
      const writes = writesForPlatform(getInstallRecipe('claude.uninstall').writes, 'win32');
      expect(writes).toEqual([
        '%USERPROFILE%\\.local\\bin\\claude.exe',
        '%USERPROFILE%\\.local\\share\\claude',
      ]);
    });

    it('keeps a placeholder that reads the same on both', () => {
      const writes = writesForPlatform(getInstallRecipe('fnm.node.install').writes, 'win32');
      expect(writes).toEqual(['<FNM_DIR>/node-versions']);
    });

    it('keeps every entry rather than disclosing nothing for a single-platform recipe', () => {
      const recipe = getInstallRecipe('winget.node.install');
      expect(writesForPlatform(recipe.writes, 'linux')).toEqual([...recipe.writes]);
    });
  });

  it.each(['codex.install', 'codex.update'] as const)('%s never asks a question', (id) => {
    const env = INSTALL_RECIPES.find((recipe) => recipe.id === id)?.env;
    expect(
      env,
      `(${id}): expected env: {"CODEX_NON_INTERACTIVE":"1"} | received: ${JSON.stringify(env)}`
    ).toEqual({ CODEX_NON_INTERACTIVE: '1' });
  });

  it('offers uninstall and update recipes as copy-only when no vendor shape exists', () => {
    for (const id of ['codex.uninstall', 'cursor.uninstall', 'antigravity.uninstall'] as const) {
      const recipe = getInstallRecipe(id);
      expect(recipe.argv).toBeUndefined();
      expect(recipe.unrunnableReason).toBe('vendor-undocumented');
      expect(recipe.copyCommand({ kind: 'none' }, 'linux').length).toBeGreaterThan(0);
    }
  });

  it('updates the Cursor CLI by the probed path, copied as `agent` and not the editor launcher', () => {
    const recipe = getInstallRecipe('cursor.update');
    expect(
      recipe.argv?.(
        { kind: 'none' },
        { platform: 'linux', binaryPaths: { cursor: '/home/me/.local/bin/agent' } }
      )
    ).toEqual(['/home/me/.local/bin/agent', 'update']);
    expect(recipe.copyCommand({ kind: 'none' }, 'linux')).toBe('agent update');
    expect(recipe.binaryName, 'preview name while the CLI is unresolved').toBe('agent');
  });

  describe('copyable uninstall commands', () => {
    const NONE = { kind: 'none' } as const;

    async function writeHomeFile(home: string, path: string): Promise<void> {
      await mkdir(dirname(join(home, path)), { recursive: true });
      await writeFile(join(home, path), 'x');
    }

    /** `target` is relative to the home directory; the link itself is absolute, as installers write it. */
    async function linkInBin(home: string, name: string, target: string): Promise<void> {
      await mkdir(join(home, '.local/bin'), { recursive: true });
      await symlink(join(home, target), join(home, '.local/bin', name));
    }

    /** Runs the command a user would paste, with `home` as the home directory. */
    async function runInHome(command: string, home: string): Promise<void> {
      const child = Bun.spawn(['sh', '-c', command], {
        env: { HOME: home, PATH: process.env.PATH },
        stderr: 'pipe',
      });
      const [exitCode, stderr] = await Promise.all([child.exited, child.stderr.text()]);
      expect({ exitCode, stderr }, command).toEqual({ exitCode: 0, stderr: '' });
    }

    /** Which of `paths` are still there; a dangling link counts as there. */
    const remaining = (home: string, paths: readonly string[]) =>
      paths.filter((path) => lstatSync(join(home, path), { throwIfNoEntry: false }) !== undefined);

    it.skipIf(process.platform === 'win32')(
      'removes the Cursor CLI and keeps its settings and worker data',
      async () => {
        const home = makeHome();
        const program = '.local/share/cursor-agent/versions/2026.12.23-045d656/cursor-agent';
        const kept = [
          '.cursor/cli-config.json',
          '.cursor/skills/review/SKILL.md',
          '.local/share/cursor-agent/artifacts/recording.mp4',
          '.local/bin/other-tool',
        ];
        await Promise.all([program, ...kept].map((path) => writeHomeFile(home, path)));
        await linkInBin(home, 'agent', program);
        await linkInBin(home, 'cursor-agent', program);

        await runInHome(getInstallRecipe('cursor.uninstall').copyCommand(NONE, 'linux'), home);

        expect(
          remaining(home, [
            '.local/bin/agent',
            '.local/bin/cursor-agent',
            '.local/share/cursor-agent/versions',
            ...kept,
          ])
        ).toEqual(kept);
      }
    );

    it.skipIf(process.platform === 'win32')(
      "keeps another vendor's `agent` command when it removes Cursor",
      async () => {
        const home = makeHome();
        await writeHomeFile(home, '.grok/bin/agent-host');
        await linkInBin(home, 'agent', '.grok/bin/agent-host');

        await runInHome(getInstallRecipe('cursor.uninstall').copyCommand(NONE, 'linux'), home);

        expect(remaining(home, ['.local/bin/agent'])).toEqual(['.local/bin/agent']);
      }
    );

    it.skipIf(process.platform === 'win32')(
      'removes both Codex commands and keeps its settings',
      async () => {
        const home = makeHome();
        const release = '.codex/packages/standalone/current/bin';
        await writeHomeFile(home, `${release}/codex`);
        await writeHomeFile(home, `${release}/codex-code-mode-host`);
        await writeHomeFile(home, '.codex/config.toml');
        await linkInBin(home, 'codex', `${release}/codex`);
        await linkInBin(home, 'codex-code-mode-host', `${release}/codex-code-mode-host`);

        await runInHome(getInstallRecipe('codex.uninstall').copyCommand(NONE, 'linux'), home);

        expect(
          remaining(home, [
            '.local/bin/codex',
            '.local/bin/codex-code-mode-host',
            '.codex/packages/standalone',
            '.codex/config.toml',
          ])
        ).toEqual(['.codex/config.toml']);
      }
    );

    it('names only program files of Cursor on Windows', () => {
      const recipe = getInstallRecipe('cursor.uninstall');
      expect(recipe.copyCommand(NONE, 'win32')).toBe(
        'Get-ChildItem "$env:LOCALAPPDATA\\cursor-agent\\*" -File -Include agent.*, cursor-agent.* | Remove-Item -Force; ' +
          'Remove-Item "$env:LOCALAPPDATA\\cursor-agent\\versions" -Recurse -Force'
      );
      expect(writesForPlatform(recipe.writes, 'win32')).toEqual([
        '%LOCALAPPDATA%\\cursor-agent\\agent.*',
        '%LOCALAPPDATA%\\cursor-agent\\cursor-agent.*',
        '%LOCALAPPDATA%\\cursor-agent\\versions',
      ]);
    });

    it.each(['cursor.install', 'cursor.update'] as const)(
      '%s declares where the vendor scripts write',
      (id) => {
        const { writes } = getInstallRecipe(id);
        expect(writesForPlatform(writes, 'linux')).toEqual([
          '$HOME/.local/bin/agent',
          '$HOME/.local/bin/cursor-agent',
          '$HOME/.local/share/cursor-agent',
        ]);
        expect(writesForPlatform(writes, 'win32')).toEqual([
          '%LOCALAPPDATA%\\cursor-agent',
          'HKCU\\Environment (user PATH)',
        ]);
      }
    );

    // `writesForPlatform` falls back to the other platform's paths when a list
    // has none for this one, so a missing spelling would name paths that do not
    // exist on the machine.
    it.each(INSTALL_RECIPES.filter((recipe) => recipe.action === 'uninstall'))(
      '$id lists its own paths on every platform',
      ({ writes, platforms }) => {
        expect(platforms.length).toBeGreaterThan(0);
        for (const platform of platforms) {
          const paths = writesForPlatform(writes, platform);
          expect(paths.length, platform).toBeGreaterThan(0);
          for (const write of paths) {
            expect(write, platform).toMatch(platform === 'win32' ? /^%/ : /^\$HOME\//);
          }
        }
      }
    );
  });

  describe('antigravity recipes', () => {
    const NONE = { kind: 'none' } as const;

    it('downloads the documented install scripts: bash on POSIX, PowerShell on win32', () => {
      const recipe = getInstallRecipe('antigravity.install');
      expect(recipe.platforms).toEqual(['darwin', 'linux', 'win32']);
      for (const platform of ['darwin', 'linux'] as const) {
        expect(recipe.download?.[platform], `${platform} download`).toMatchObject({
          url: 'https://antigravity.google/cli/install.sh',
          interpreter: 'bash',
        });
      }
      expect(recipe.download?.win32).toMatchObject({
        url: 'https://antigravity.google/cli/install.ps1',
        interpreter: 'powershell',
      });
    });

    it('runs the prepared installer with no flag the vendor docs do not show for it', () => {
      const recipe = getInstallRecipe('antigravity.install');
      expect(recipe.argv?.(NONE, { platform: 'linux', binaryPaths: {} })).toEqual(['bash']);
      expect(recipe.argv?.(NONE, { platform: 'win32', binaryPaths: {} })).toEqual([
        'powershell',
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
      ]);
    });

    it('copies the documented one-liner for each platform', () => {
      const recipe = getInstallRecipe('antigravity.install');
      expect(recipe.copyCommand(NONE, 'linux')).toBe(
        'curl -fsSL https://antigravity.google/cli/install.sh | bash'
      );
      expect(recipe.copyCommand(NONE, 'darwin')).toBe(
        'curl -fsSL https://antigravity.google/cli/install.sh | bash'
      );
      expect(recipe.copyCommand(NONE, 'win32')).toBe(
        'irm https://antigravity.google/cli/install.ps1 | iex'
      );
    });

    it('updates through `agy update` by the probed path, copied as the bare `agy`', () => {
      const recipe = getInstallRecipe('antigravity.update');
      expect(recipe.requires).toEqual(['antigravity']);
      expect(
        recipe.argv?.(NONE, {
          platform: 'linux',
          binaryPaths: { antigravity: '/home/me/.local/bin/agy' },
        })
      ).toEqual(['/home/me/.local/bin/agy', 'update']);
      expect(recipe.copyCommand(NONE, 'linux')).toBe('agy update');
      expect(() => recipe.argv?.(NONE, { platform: 'linux', binaryPaths: {} })).toThrow(
        'Absolute path for "antigravity" is required to run this recipe.'
      );
    });

    it('offers the uninstall as a copy-only removal of the binary, never ~/.gemini', () => {
      const recipe = getInstallRecipe('antigravity.uninstall');
      expect(recipe.argv).toBeUndefined();
      expect(recipe.unrunnableReason).toBe('vendor-undocumented');
      expect(recipe.copyCommand(NONE, 'linux')).toBe('rm -f ~/.local/bin/agy');
      expect(recipe.copyCommand(NONE, 'win32')).toBe(
        'Remove-Item "$env:LOCALAPPDATA\\agy\\bin" -Recurse -Force'
      );
      expect(recipe.writes.join(' ')).not.toContain('.gemini');
    });

    it('re-probes the antigravity agent target and counts as installable on every platform', () => {
      for (const id of [
        'antigravity.install',
        'antigravity.update',
        'antigravity.uninstall',
      ] as const) {
        expect(getInstallRecipe(id).probe, id).toEqual([
          { kind: 'agent', targetId: 'antigravity' },
        ]);
      }
      for (const platform of ['darwin', 'linux', 'win32']) {
        expect(hasInstallRecipeForRuntime('antigravity', platform), platform).toBe(true);
      }
    });

    it('discloses the PATH edits the installer makes, narrowed per platform', () => {
      const { writes } = getInstallRecipe('antigravity.install');
      expect(writesForPlatform(writes, 'linux')).toEqual([
        '$HOME/.local/bin/agy',
        '$HOME/.bashrc',
        '$HOME/.profile',
      ]);
      expect(writesForPlatform(writes, 'win32')).toEqual([
        '%LOCALAPPDATA%\\agy\\bin',
        'HKCU\\Environment (user PATH)',
      ]);
    });
  });
});
