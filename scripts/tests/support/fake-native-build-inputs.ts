import {
  chmodSync,
  cpSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

import { ROOT_DIR } from '../../lib/config';
import { ALL_BINARY_TARGETS, type ReleasePlatformId } from '../../lib/release-targets';
import { cargoRuntimeOutputPath } from '../../lib/runtime-build';
import { RELEASE_STAMP_MAGIC, RELEASE_STAMP_SLOT_BYTES } from '../../lib/runtime-stamp';
import { createScratchDirs } from './scratch-dirs';

const SOURCE_SHA = 'abcdef0123456789abcdef0123456789abcdef01';

/** The slot `src/main.rs` links in before stamping: the magic, then zeros. */
export function unstampedReleaseSlot(): Uint8Array {
  const slot = new Uint8Array(RELEASE_STAMP_SLOT_BYTES);
  slot.set(RELEASE_STAMP_MAGIC, 0);
  return slot;
}

/** Minimal source inputs and named git/cargo/bun fakes for the real packaging CLI. */
export class FakeNativeBuildInputs {
  private readonly scratch = createScratchDirs();
  readonly root = this.scratch.make('native-build-command-');
  readonly command = join(this.root, 'scripts/lib/build.mjs');
  readonly runtimeCommand = join(this.root, 'scripts/lib/build-runtime.mjs');
  readonly fakeBin = join(this.root, 'fake-bin');
  readonly runtime = join(this.root, 'fake-runtime');
  /** Written when the app is imported with this machine's environment. */
  readonly leakedEnvironment = join(this.root, 'leaked-environment');
  readonly version = '1.2.3';
  readonly sourceSha = SOURCE_SHA;

  constructor(readonly platform: ReleasePlatformId) {}

  private write(relative: string, content: string, executable = false): void {
    const path = join(this.root, relative);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
    if (executable) chmodSync(path, 0o755);
  }

  /** Copy the installed Elysia and the packages installed beside it for its own imports. */
  private copyElysia(destination: string): void {
    const installed = dirname(realpathSync(join(ROOT_DIR, 'apps/api/node_modules/elysia')));
    for (const name of readdirSync(installed)) {
      const names = name.startsWith('@')
        ? readdirSync(join(installed, name)).map((scoped) => join(name, scoped))
        : [name];
      for (const entry of names) {
        cpSync(realpathSync(join(installed, entry)), join(destination, entry), { recursive: true });
      }
    }
  }

  /** Bundle the actual CLI and prepare inputs without Cargo or a frontend build. @example await fake.prepare(); */
  async prepare(): Promise<void> {
    this.write('package.json', JSON.stringify({ version: this.version, type: 'module' }));
    this.write(
      'tsconfig.json',
      JSON.stringify({
        compilerOptions: { baseUrl: '.', paths: { '#build-value': ['./root-value.ts'] } },
      })
    );
    this.write(
      'tsconfig.native-build.json',
      readFileSync(join(ROOT_DIR, 'tsconfig.native-build.json'), 'utf8')
    );
    this.write('root-value.ts', "export const value = 'root-config';\n");
    this.write(
      'apps/api/tsconfig.json',
      JSON.stringify({
        compilerOptions: { baseUrl: '.', paths: { '#build-value': ['./api-value.ts'] } },
      })
    );
    this.write('apps/api/api-value.ts', "export const value = 'api-config';\n");
    // A real Elysia app: the native build runs Elysia's plugin on this path. It prints the answer of
    // one captured route, which it could not give if the plugin had stripped the route compiler
    // without capturing the route. `MANGO_HOME` is read at import, as the hub's configuration is.
    // Copied, not linked: a link resolves into the checkout, and the hub's module paths would then
    // carry whatever directory names the checkout sits under.
    this.copyElysia(join(this.root, 'apps/api/node_modules'));
    this.write('apps/api/.env', 'NATIVE_BUILD_FAKE_DOTENV=not for the captured app\n');
    this.write(
      'apps/api/src/app.ts',
      [
        "import { writeFileSync } from 'node:fs';",
        "import { Elysia, t } from 'elysia';",
        "import { value } from '#build-value';",
        `if (process.env.NATIVE_BUILD_FAKE_SECRET || process.env.NATIVE_BUILD_FAKE_DOTENV) writeFileSync(${JSON.stringify(this.leakedEnvironment)}, 'leaked');`,
        "export const app = new Elysia().get('/value', { response: t.Object({ value: t.String() }) }, () => ({ value }));",
        '',
      ].join('\n')
    );
    this.write(
      'apps/api/src/index.ts',
      [
        "import { app } from './app';",
        "const response = await app.handle(new Request('http://localhost/value'));",
        'console.log((await response.json()).value);',
        '',
      ].join('\n')
    );
    this.write(
      'apps/api/src/server/embedded-frontend.ts',
      'export function registerEmbeddedFrontend(_files: Record<string, string | null>, _encodings: Record<string, Record<string, string>>, _identity: Record<string, { bytes: number; etag: string }>) {}\n'
    );
    this.write('apps/frontend/dist/index.html', '<html>packaging fixture</html>');
    this.write(
      'apps/frontend/dist/build-info.json',
      JSON.stringify({
        gitSha: SOURCE_SHA.slice(0, 12),
        gitDirty: false,
        builtAt: '2026-01-01T00:00:00.000Z',
        buildType: 'production',
      })
    );
    // The fake runtime embeds an unstamped release slot as a file and reports whatever the slot
    // holds when it runs, so it prints the release version only after the build scripts stamp it
    // (the real runtime reads `RELEASE_STAMP` the same way).
    writeFileSync(join(this.root, 'release-slot.bin'), unstampedReleaseSlot());
    this.write(
      'fake-runtime.ts',
      [
        "import slotPath from './release-slot.bin' with { type: 'file' };",
        'const slot = new Uint8Array(await Bun.file(slotPath).arrayBuffer());',
        `const lengthAt = ${RELEASE_STAMP_MAGIC.length};`,
        'const length = slot[lengthAt];',
        "console.log(length === 0 ? '(unstamped)' : new TextDecoder().decode(slot.subarray(lengthAt + 1, lengthAt + 1 + length)));",
        '',
      ].join('\n')
    );
    this.write('fake-bin/bun', '#!/bin/sh\necho "unexpected PATH compiler" >&2\nexit 91\n', true);
    this.write(
      'fake-bin/git',
      `#!/bin/sh\ncase "$*" in\n  'rev-parse HEAD') echo '${SOURCE_SHA}';;\n  'rev-parse --short=12 HEAD') echo '${SOURCE_SHA.slice(0, 12)}';;\n  'status --porcelain') exit 0;;\n  'status --porcelain --untracked-files=normal') printf '%s' "$NATIVE_BUILD_FAKE_GIT_STATUS";;\n  *) echo "unexpected fake git arguments: $*" >&2; exit 92;;\nesac\n`,
      true
    );
    this.write(
      'fake-bin/cargo',
      '#!/bin/sh\nexec cp "$NATIVE_BUILD_FAKE_RUNTIME" "$NATIVE_BUILD_FAKE_TARGET"\n',
      true
    );
    const target = ALL_BINARY_TARGETS.find((candidate) => candidate.arch === this.platform);
    if (!target) throw new Error(`expected release platform | received: ${this.platform}`);
    mkdirSync(dirname(cargoRuntimeOutputPath(join(this.root, 'target'), target)), {
      recursive: true,
    });
    const compiled = Bun.spawnSync(
      [
        process.execPath,
        'build',
        join(this.root, 'fake-runtime.ts'),
        '--compile',
        '--outfile',
        this.runtime,
      ],
      { stdout: 'pipe', stderr: 'pipe', timeout: 30000 }
    );
    if (compiled.exitCode !== 0)
      throw new Error(
        `expected fake runtime compile exit 0 | received: ${compiled.exitCode} ${compiled.stderr.toString()}`
      );
    await this.bundleCommand('scripts/build.ts', 'build.mjs');
    // `build.ts` starts this one by its repository path.
    await this.bundleCommand('scripts/compile-hub.ts', '../compile-hub.ts');
  }

  private async bundleCommand(entrypoint: string, name: string): Promise<void> {
    const bundle = await Bun.build({
      entrypoints: [join(ROOT_DIR, entrypoint)],
      outdir: dirname(this.command),
      naming: name,
      target: 'bun',
      format: 'esm',
      packages: 'bundle',
    });
    if (!bundle.success)
      throw new Error(
        `expected ${entrypoint} CLI bundle | received: ${bundle.logs.map((message) => message.message).join('\n')}`
      );
  }

  /** Run packaging with PATH compiler shadowed and all runtime outputs inside the fixture. @example fake.run(['--hub-only']); */
  run(extraArgs: readonly string[] = []) {
    return this.invoke(this.command, [
      '--binary',
      '--reuse-frontend',
      '--platform',
      this.platform,
      ...extraArgs,
    ]);
  }

  /** Run the real runtime CLI against a named checkout status and fake Cargo. @example await fake.runRuntimeBuild(['--artifact-profile', 'shipping']); */
  async runRuntimeBuild(extraArgs: readonly string[], gitStatus = '') {
    await this.bundleCommand('scripts/build-runtime.ts', 'build-runtime.mjs');
    return this.invoke(this.runtimeCommand, ['--platform', this.platform, ...extraArgs], gitStatus);
  }

  private invoke(command: string, args: readonly string[], gitStatus = '') {
    const target = ALL_BINARY_TARGETS.find((candidate) => candidate.arch === this.platform);
    if (!target) throw new Error(`expected release platform | received: ${this.platform}`);
    return Bun.spawnSync([process.execPath, command, ...args], {
      cwd: this.root,
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: 30000,
      env: {
        ...process.env,
        PATH: `${this.fakeBin}:${process.env.PATH ?? ''}`,
        VERSION: this.version,
        SOURCE_SHA: this.sourceSha,
        NATIVE_BUILD_FAKE_SECRET: 'not for the captured app',
        CARGO_TARGET_DIR: join(this.root, 'target'),
        RUNTIME_DIR: '',
        DRY_RUN: '',
        NATIVE_BUILD_FAKE_RUNTIME: this.runtime,
        NATIVE_BUILD_FAKE_GIT_STATUS: gitStatus,
        NATIVE_BUILD_FAKE_TARGET: cargoRuntimeOutputPath(join(this.root, 'target'), target),
      },
    });
  }

  /** Remove only the fixture's temporary inputs and outputs. @example fake.dispose(); */
  dispose(): void {
    this.scratch.removeAll();
  }
}
