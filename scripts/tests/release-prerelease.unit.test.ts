import { describe, expect, test } from 'bun:test';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { ROOT_DIR } from '../lib/config';
import { readText } from './support/read-text';
import { useScratchDirs } from './support/scratch-dirs';
import { extractJobBlock, extractStepBlocks, parseNeedsList } from './support/workflow-blocks';

const makeDir = useScratchDirs();

// Neither release path is reachable from a branch build, and a scratch tag is
// not an option: immutable releases are enabled on this repository, so a
// throwaway `v0.0.0-rc.1` would publish a real release and reserve that tag
// name permanently. So the pre-release condition is proved the only way that
// leaves no trace — by running the workflow's own script against fake `gh` and
// `docker` binaries and reading the argv they were handed.

const RELEASE_WORKFLOW = '.github/workflows/release.yml';

const releaseWorkflow = readText(RELEASE_WORKFLOW);

/**
 * The shell script of one named step, dedented to column zero so it can be fed
 * to bash. Read out of the workflow rather than duplicated here: a copy would
 * keep passing after the workflow changed underneath it — which is also why the
 * dedent is measured from the script's own first line instead of assuming the
 * column job steps happen to sit at today.
 * // Usage: stepScript('docker', 'Build and publish images (…)')
 */
function stepScript(job: string, stepName: string): string {
  const block = extractStepBlocks(extractJobBlock(releaseWorkflow, job)).find((step) =>
    step.includes(`name: ${stepName}`)
  );
  expect(block, `${RELEASE_WORKFLOW} → ${job} has no step named "${stepName}"`).toBeDefined();
  const body = /\n\s+run: \|\n([\s\S]*)$/.exec(block as string)?.[1];
  expect(body, `step "${stepName}" has no \`run: |\` script`).toBeDefined();
  const lines = (body as string).split('\n');
  const indent = lines.find((line) => line.trim() !== '')?.search(/\S/) ?? 0;
  return lines.map((line) => line.slice(indent)).join('\n');
}

/**
 * A fake executable that appends its argv to `$ARGV_LOG`, one invocation per
 * line with `|` between arguments. Space-joining would erase argument
 * boundaries — `--title "a b"` and `--title a b` log identically — and an empty
 * argument, which is exactly what a mis-quoted empty array produces, would not
 * show up at all.
 */
function argvRecorder(extra = ''): string {
  return `#!/usr/bin/env bash
(IFS='|'; printf '%s\\n' "$*" >> "$ARGV_LOG")
${extra}
exit 0
`;
}

interface StepRun {
  readonly exitCode: number | null;
  readonly output: string;
  /** One line per fake-binary invocation, arguments separated by \`|\`. */
  readonly argv: string[];
}

function runStepScript(
  script: string,
  options: { env: Record<string, string>; bin: Record<string, string>; dir?: string }
): StepRun {
  const dir = options.dir ?? makeDir('release-prerelease-');
  const binDir = join(dir, 'bin');
  mkdirSync(binDir, { recursive: true });
  for (const [name, source] of Object.entries(options.bin)) {
    writeFileSync(join(binDir, name), source, { mode: 0o755 });
  }

  // The real helpers, not stand-ins: the `--prerelease` flag has to survive
  // publish_release's own argument splitting to reach `gh release create`.
  mkdirSync(join(dir, 'scripts', 'release'), { recursive: true });
  for (const helper of ['newer-stable-release.sh', 'publish-release.sh', 'retry.sh']) {
    copyFileSync(join(ROOT_DIR, 'scripts/release', helper), join(dir, 'scripts/release', helper));
  }
  if (!existsSync(join(dir, 'release-assets'))) {
    mkdirSync(join(dir, 'release-assets'));
    writeFileSync(join(dir, 'release-assets', 'SHA256SUMS'), 'checksums of this build\n');
  }
  writeFileSync(join(dir, 'RELEASE_NOTES.md'), 'notes\n');

  const argvLog = join(dir, 'argv.log');
  const proc = Bun.spawnSync({
    // The shell GitHub actually gives a `run:` with no `shell:` key on Linux:
    // `bash -e {0}`. Not `-o pipefail`, which is only added when the step asks
    // for `shell: bash` — asserting a stricter contract than production would
    // let a script that CI still breaks on pass here.
    cmd: ['bash', '--noprofile', '--norc', '-e', '-c', script],
    cwd: dir,
    env: {
      PATH: `${binDir}:${process.env.PATH ?? ''}`,
      ARGV_LOG: argvLog,
      GITHUB_OUTPUT: join(dir, 'github-output'),
      ...options.env,
    },
    stdout: 'pipe',
    stderr: 'pipe',
  });

  return {
    exitCode: proc.exitCode,
    output: proc.stdout.toString() + proc.stderr.toString(),
    argv: existsSync(argvLog) ? readFileSync(argvLog, 'utf8').split('\n').filter(Boolean) : [],
  };
}

describe('the resolve step classifies the version it is releasing', () => {
  const runResolveStep = (
    env: Record<string, string>
  ): { exitCode: number | null; stderr: string; outputLines: string[] } => {
    const dir = makeDir('release-resolve-');
    const output = join(dir, 'github-output');
    writeFileSync(output, '');
    const proc = Bun.spawnSync({
      cmd: ['bash', '--noprofile', '--norc', '-e', '-c', stepScript('prepare', 'Resolve version')],
      cwd: dir,
      env: { PATH: process.env.PATH ?? '', GITHUB_OUTPUT: output, INPUT_VERSION: '', ...env },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    return {
      exitCode: proc.exitCode,
      stderr: proc.stderr.toString(),
      outputLines: readFileSync(output, 'utf8').split('\n').filter(Boolean),
    };
  };

  const resolve = (env: Record<string, string>): { version: string; prerelease: string } => {
    const { exitCode, stderr, outputLines } = runResolveStep(env);
    expect(exitCode, stderr).toBe(0);
    const written = Object.fromEntries(
      outputLines.map((line) => line.split('=') as [string, string])
    );
    return { version: written.version, prerelease: written.prerelease };
  };

  test.each([
    ['v0.2.0', '0.2.0', 'false'],
    ['v0.2.0-rc.1', '0.2.0-rc.1', 'true'],
    ['v1.0.0-beta.3', '1.0.0-beta.3', 'true'],
  ])('a %s tag push resolves prerelease=%s', (ref, version, prerelease) => {
    expect(resolve({ GITHUB_REF_NAME: ref })).toEqual({ version, prerelease });
  });

  test.each([
    ['0.2.0', 'false'],
    ['0.2.0-rc.1', 'true'],
  ])('a workflow_dispatch of %s resolves prerelease=%s', (version, prerelease) => {
    // The dispatch input wins over the ref, so the classification has to be
    // made from the resolved version rather than from the tag name.
    expect(resolve({ GITHUB_REF_NAME: 'v9.9.9', INPUT_VERSION: version })).toEqual({
      version,
      prerelease,
    });
  });

  test('a dispatch input keeps its leading v out of the resolved version', () => {
    // The input is documented as "without the leading v", and nothing downstream
    // catches one: `check:versions --expect` normalizes before comparing, so
    // `v0.2.0` clears every gate and first surfaces as the tag `vv0.2.0` — a name
    // immutable releases reserve permanently. The tag-push branch already strips
    // it; this branch has to agree.
    expect(resolve({ GITHUB_REF_NAME: 'v9.9.9', INPUT_VERSION: 'v0.2.0' })).toEqual({
      version: '0.2.0',
      prerelease: 'false',
    });
  });

  test.each([' v0.2.0', '0.2.0 ', '\t0.2.0'])(
    'a dispatch input of %j keeps whitespace out of the resolved version',
    (input) => {
      // normalizeVersion trims before it strips the `v`, so a pasted " v0.2.0"
      // clears `check:versions --expect` — and then names the tag "v v0.2.0",
      // which git refuses, after the whole distribution has already been built.
      // The two normalizations have to agree, in that order.
      expect(resolve({ GITHUB_REF_NAME: 'v9.9.9', INPUT_VERSION: input })).toEqual({
        version: '0.2.0',
        prerelease: 'false',
      });
    }
  );

  test('a dispatch input with an embedded newline cannot inject a second output key', () => {
    // `.trim()` only strips the ends; the workflow strips every `[[:space:]]`
    // character instead, so an embedded newline has nowhere to hide. A
    // trim-only rewrite would let it through unmasked, and `echo
    // "version=${version}"` would then split it into a second `$GITHUB_OUTPUT`
    // line — handing whatever follows the newline a free output key.
    const { exitCode, stderr, outputLines } = runResolveStep({
      GITHUB_REF_NAME: 'v9.9.9',
      INPUT_VERSION: '0.2.0\nmalicious=true',
    });
    expect(exitCode, stderr).toBe(0);
    expect(outputLines.filter((line) => line.startsWith('version='))).toEqual([
      'version=0.2.0malicious=true',
    ]);
  });
});

// Exercise the workflow's classification gate before its real publishing scripts.
function classificationScript(): string {
  return stepScript('validate-classification', 'Validate prerelease classification');
}

describe('release classification fails before any channel can publish', () => {
  test.each(['github-release', 'docker', 'npm-publish', 'homebrew', 'scoop'])(
    '%s cannot bypass validation through the build dependency',
    (channel) => {
      const block = extractJobBlock(releaseWorkflow, channel);
      expect(parseNeedsList(block)).toContain('build');
      expect(block).not.toMatch(/(?:always|failure)\(\)/);
      expect(parseNeedsList(extractJobBlock(releaseWorkflow, 'build'))).toContain(
        'validate-classification'
      );
      const gate = extractJobBlock(releaseWorkflow, 'validate-classification');
      expect(gate).toContain('needs: prepare');
      expect(gate).toContain('if: $' + '{{ always() }}');
      expect(extractJobBlock(releaseWorkflow, 'build')).not.toMatch(/(?:always|failure)\(\)/);
      expect(gate).toContain('PRERELEASE: $' + '{{ needs.prepare.outputs.prerelease }}');
      expect(gate).not.toContain('continue-on-error:');
    }
  );

  test.each(['', 'TRUE', 'False', 'yes', '0', ' true', 'false\n'])(
    'rejects %j before GitHub Release or Docker publication',
    (prerelease) => {
      for (const [job, step, bin] of [
        [
          'github-release',
          'Create the GitHub Release',
          {
            gh: argvRecorder('[ "$1" = "release" ] && [ "$2" = "view" ] && exit 1'),
          },
        ],
        [
          'docker',
          'Build and publish images (retrying transient registry failures)',
          {
            docker: argvRecorder(),
            gh: argvRecorder(),
          },
        ],
      ] as const) {
        const result = runStepScript(`${classificationScript()}\n${stepScript(job, step)}`, {
          env: {
            PRERELEASE: prerelease,
            VERSION: '0.2.0-rc.1',
            IMAGE: 'ghcr.io/example/mangostudio',
            GH_TOKEN: 'fake',
          },
          bin,
        });
        expect(result.exitCode, `${job} published as stable: ${result.argv.join('\n')}`).not.toBe(
          0
        );
        expect(result.output).toContain(
          `Invalid prerelease classification '${prerelease}'; expected exactly true or false`
        );
        expect(result.argv).toEqual([]);
      }
    }
  );

  test.each(['true', 'false'])('accepts exactly %s', (prerelease) => {
    const result = runStepScript(classificationScript(), {
      env: { PRERELEASE: prerelease },
      bin: {},
    });
    expect(result.exitCode, result.output).toBe(0);
  });
});

type SimulatedResult = 'success' | 'failure' | 'skipped';
interface ChannelJob {
  needs?: string | string[];
  if?: string;
  steps?: Array<{
    id?: string;
    if?: string;
    run?: string;
    env?: Record<string, string>;
    with?: Record<string, string>;
  }>;
}

// A deliberately bounded Actions simulation: dependencies and the three actual
// channel expressions come from YAML. Builds/publish actions are receipts only;
// the classification gate and npm's newer-release check run their real shell scripts
// with no network commands. `published` is the repository's stable releases while
// 0.2.0 is released.
function simulateReleaseChannels(
  prepare: SimulatedResult,
  prerelease?: string,
  published: readonly string[] = []
): { validation: SimulatedResult; publications: string[] } {
  const workflow = Bun.YAML.parse(releaseWorkflow) as { jobs: Record<string, ChannelJob> };
  const results = new Map<string, SimulatedResult>([['prepare', prepare]]);
  const publications: string[] = [];
  const output = prerelease ?? '';
  // A step that was skipped or did not run leaves its outputs empty.
  let newer = '';
  const compare = (expression: string): boolean => {
    const match =
      /^(needs\.prepare\.outputs\.prerelease|steps\.current\.outputs\.newer) (==|!=) '([^']*)'$/.exec(
        expression
      );
    if (!match) throw new Error(`Unsupported channel condition: ${expression}`);
    // GitHub string equality ignores case. The real shell validation must
    // reject TRUE/False before this comparison can select a publishing job.
    const value = match[1].startsWith('needs.') ? output : newer;
    const equal = value.toLowerCase() === match[3].toLowerCase();
    return match[2] === '==' ? equal : !equal;
  };
  // `a && 'x' || b && 'y' || 'z'`: the value of the first condition that holds, else the last.
  const choose = (expression: string): string => {
    const body = /^\$\{\{ (.*) \}\}$/.exec(expression)?.[1] ?? '';
    for (const term of body.split(' || ')) {
      const choice = /^(?:(.+) && )?'([^']*)'$/.exec(term);
      if (!choice) throw new Error(`Unsupported npm dist-tag expression: ${expression}`);
      if (choice[1] === undefined || compare(choice[1])) return choice[2];
    }
    throw new Error(`npm dist-tag expression without a default: ${expression}`);
  };
  const run = (id: string): SimulatedResult => {
    const previous = results.get(id);
    if (previous) return previous;
    const job = workflow.jobs[id];
    if (!job) throw new Error(`Missing release job: ${id}`);
    const needs = typeof job.needs === 'string' ? [job.needs] : (job.needs ?? []);
    const dependenciesSucceeded = needs.map(run).every((result) => result === 'success');
    const always = job.if === '$' + '{{ always() }}';
    let result: SimulatedResult = 'skipped';
    if (always || (dependenciesSucceeded && (!job.if || compare(job.if)))) {
      result = 'success';
      if (id === 'validate-classification') {
        const binding = job.steps?.find((step) => step.env?.PRERELEASE)?.env?.PRERELEASE;
        if (binding !== '$' + '{{ needs.prepare.outputs.prerelease }}') {
          throw new Error(`Unsupported classification binding: ${binding}`);
        }
        // Skipped/failed prepare exposes no job output, even if an old value
        // was supplied by the fixture. A missing output omits the env key.
        const value = prepare === 'success' ? prerelease : undefined;
        const gate = runStepScript(classificationScript(), {
          env: value === undefined ? {} : { PRERELEASE: value },
          bin: {},
        });
        result = gate.exitCode === 0 ? 'success' : 'failure';
      } else if (id === 'npm-publish') {
        const check = job.steps?.find((step) => step.id === 'current');
        if (check?.run && (!check.if || compare(check.if))) {
          const dir = makeDir('release-npm-');
          const step = runStepScript(check.run, {
            dir,
            env: { VERSION: '0.2.0', GH_TOKEN: 'fake' },
            bin: { gh: fakeReleasesGh(published) },
          });
          expect(step.exitCode, step.output).toBe(0);
          newer = /^newer=(.*)$/m.exec(readFileSync(join(dir, 'github-output'), 'utf8'))?.[1] ?? '';
        }
        const expression = job.steps?.find((step) => step.with?.['dist-tag'])?.with?.['dist-tag'];
        publications.push(`npm:${choose(expression ?? '') || 'latest'}`);
      } else if (['github-release', 'docker', 'homebrew', 'scoop'].includes(id)) {
        publications.push(id);
      }
    }
    results.set(id, result);
    return result;
  };
  for (const channel of ['github-release', 'docker', 'npm-publish', 'homebrew', 'scoop']) {
    run(channel);
  }
  return { validation: results.get('validate-classification') ?? 'skipped', publications };
}

describe('all publishing channel decisions share the validated output boundary', () => {
  test.each([
    {
      name: 'stable',
      value: 'false',
      expected: ['github-release', 'docker', 'npm:latest', 'homebrew', 'scoop'],
    },
    { name: 'prerelease', value: 'true', expected: ['github-release', 'docker', 'npm:next'] },
  ])('$name selects the expected channels and npm dist-tag', ({ value, expected }) => {
    expect(simulateReleaseChannels('success', value)).toEqual({
      validation: 'success',
      publications: [...expected],
    });
  });

  test('npm publishes 0.2.0 as superseded once 0.2.1 is out, and as latest until then', () => {
    const npmTag = (prerelease: string, published: readonly string[]) =>
      simulateReleaseChannels('success', prerelease, published).publications.find((publication) =>
        publication.startsWith('npm:')
      );

    expect(npmTag('false', ['v0.2.0', 'v0.2.1'])).toBe('npm:superseded');
    expect(npmTag('false', ['v0.1.1', 'v0.2.0'])).toBe('npm:latest');
    expect(npmTag('true', ['v0.2.0', 'v0.2.1'])).toBe('npm:next');
  });

  test.each([
    { name: 'missing output', value: undefined },
    { name: 'empty output', value: '' },
    { name: 'uppercase true', value: 'TRUE' },
    { name: 'mixed-case false', value: 'False' },
    { name: 'unexpected spelling', value: 'yes' },
    { name: 'numeric false', value: '0' },
    { name: 'leading space', value: ' true' },
    { name: 'trailing newline', value: 'false\n' },
  ])('$name fails validation and selects no publishing channel', ({ value }) => {
    expect(simulateReleaseChannels('success', value)).toEqual({
      validation: 'failure',
      publications: [],
    });
  });

  test.each(['skipped', 'failure'] as const)(
    '%s prepare still runs validation and blocks every channel',
    (prepare) => {
      expect(simulateReleaseChannels(prepare, 'false')).toEqual({
        validation: 'failure',
        publications: [],
      });
    }
  );
});

// Named fake of `gh` for a repository whose published stable releases are `tags`.
// `gh release view` reports the release as missing, which is the state a first
// publish starts from; publish_release treats a non-zero exit as "missing" and
// goes on to create.
function fakeReleasesGh(tags: readonly string[], extra = ''): string {
  return argvRecorder(`
if [ "$1 $2" = "release view" ]; then exit 1; fi
if [ "$1 $2" = "release list" ]; then printf '%s\\n' ${tags.join(' ')}; fi
${extra}`);
}

describe('the GitHub Release step marks a pre-release as one', () => {
  const publish = (
    prerelease: string,
    version = '0.2.0-rc.1',
    published: readonly string[] = []
  ): StepRun =>
    runStepScript(stepScript('github-release', 'Create the GitHub Release'), {
      env: { PRERELEASE: prerelease, VERSION: version, GH_TOKEN: 'fake' },
      bin: { gh: fakeReleasesGh(published) },
    });

  // Membership in the argument list, not a substring of the joined log: a
  // `|--prerelease|` match also asserts that something follows it, so reordering
  // the flags array fails the test for a reason it does not name.
  const createArgv = (result: StepRun): string[] => {
    const create = result.argv.find((call) => call.startsWith('release|create'));
    // Named here rather than in each caller: without it a missing create call
    // reports as "[''] does not contain --prerelease", which blames the flag
    // for a publish that never happened.
    expect(create, `no \`gh release create\` call was recorded:\n${result.output}`).toBeDefined();
    return (create as string).split('|');
  };
  const hasFlag = (argv: readonly string[], flag: string): boolean =>
    argv.some((part) => part === flag || part.startsWith(`${flag}=`));

  test('passes --prerelease and --latest=false for a pre-release version', () => {
    const result = publish('true');
    expect(result.exitCode, result.output).toBe(0);
    const argv = createArgv(result);
    expect(argv).toContain('--prerelease');
    // `--prerelease` labels the release; the Latest marker is a separate field,
    // and it is the one `/releases/latest` — and therefore install.sh —
    // resolves.
    expect(argv).toContain('--latest=false');
  });

  test('passes neither for a stable version, and no empty argument in their place', () => {
    const result = publish('false');
    expect(result.exitCode, result.output).toBe(0);
    const argv = createArgv(result);
    expect(hasFlag(argv, '--prerelease')).toBe(false);
    expect(hasFlag(argv, '--latest')).toBe(false);
    // An unquoted or mis-quoted empty flags array would hand `gh` an empty
    // argument, which it reads as a positional asset path and rejects. The
    // argv log keeps boundaries visible precisely so this is observable.
    expect(argv).not.toContain('');
  });

  test('a stable release older than a published one does not take the Latest marker', () => {
    const older = publish('false', '0.2.0', ['v0.1.1', 'v0.2.1']);
    expect(older.exitCode, older.output).toBe(0);
    expect(createArgv(older)).toContain('--latest=false');
    expect(createArgv(older)).not.toContain('--prerelease');

    const newest = publish('false', '0.2.1', ['v0.1.1', 'v0.2.0']);
    expect(newest.exitCode, newest.output).toBe(0);
    expect(hasFlag(createArgv(newest), '--latest')).toBe(false);
  });

  test('carries the release notes and the tag either way', () => {
    for (const prerelease of ['true', 'false']) {
      const create = publish(prerelease).argv.find((call) => call.startsWith('release|create'));
      expect(create, prerelease).toContain('release|create|v0.2.0-rc.1|');
      expect(create, prerelease).toContain('|--notes-file|RELEASE_NOTES.md');
      expect(create, prerelease).toContain('|--title|v0.2.0-rc.1');
    }
  });
});

describe('the Docker step keeps the floating tags on the last stable', () => {
  const build = (
    prerelease: string,
    version = '0.2.0-rc.1',
    published: readonly string[] = []
  ): StepRun =>
    runStepScript(
      stepScript('docker', 'Build and publish images (retrying transient registry failures)'),
      {
        env: {
          PRERELEASE: prerelease,
          VERSION: version,
          IMAGE: 'ghcr.io/juliopolycarpo/mangostudio',
          GH_TOKEN: 'fake',
        },
        bin: { docker: argvRecorder(), gh: fakeReleasesGh(published) },
      }
    );

  // No `part !== ''` filter: an empty argument is what a mis-quoted tag array
  // produces, and dropping it here would hide the one failure the argv log keeps
  // boundaries visible for — the same failure the GitHub Release case asserts on.
  const tags = (result: StepRun): string[] =>
    result.argv.flatMap((call) => {
      const parts = call.split('|');
      return parts.filter((_part, index) => parts[index - 1] === '--tag');
    });

  test('a pre-release publishes only version-pinned tags', () => {
    const result = build('true');
    expect(result.exitCode, result.output).toBe(0);
    expect(tags(result).sort()).toEqual([
      'ghcr.io/juliopolycarpo/mangostudio:0.2.0-rc.1',
      'ghcr.io/juliopolycarpo/mangostudio:0.2.0-rc.1-alpine',
      'ghcr.io/juliopolycarpo/mangostudio:0.2.0-rc.1-bookworm',
    ]);
  });

  test('a stable release also moves latest, bookworm and alpine', () => {
    const result = build('false');
    expect(result.exitCode, result.output).toBe(0);
    expect(tags(result).sort()).toEqual([
      'ghcr.io/juliopolycarpo/mangostudio:0.2.0-rc.1',
      'ghcr.io/juliopolycarpo/mangostudio:0.2.0-rc.1-alpine',
      'ghcr.io/juliopolycarpo/mangostudio:0.2.0-rc.1-bookworm',
      'ghcr.io/juliopolycarpo/mangostudio:alpine',
      'ghcr.io/juliopolycarpo/mangostudio:bookworm',
      'ghcr.io/juliopolycarpo/mangostudio:latest',
    ]);
  });

  test('a re-run of an older stable release leaves the floating tags where they are', () => {
    const result = build('false', '0.2.0', ['v0.2.0', 'v0.2.1']);
    expect(result.exitCode, result.output).toBe(0);
    expect(tags(result).sort()).toEqual([
      'ghcr.io/juliopolycarpo/mangostudio:0.2.0',
      'ghcr.io/juliopolycarpo/mangostudio:0.2.0-alpine',
      'ghcr.io/juliopolycarpo/mangostudio:0.2.0-bookworm',
    ]);
    expect(result.output).toContain('::notice::v0.2.1 is a newer stable release than v0.2.0');
  });

  test('both image variants are still built in either mode', () => {
    for (const prerelease of ['true', 'false']) {
      const result = build(prerelease);
      expect(
        result.argv.filter((call) => call.startsWith('buildx|build')),
        prerelease
      ).toHaveLength(2);
      expect(
        result.argv.some((call) => call.includes('|--file|Dockerfile.alpine|')),
        prerelease
      ).toBe(true);
    }
  });
});

interface ScriptStep {
  readonly if?: string;
  readonly run?: string;
}

// Named fake of the read-only `gh` calls the tap and bucket jobs make. The release was
// published by an earlier build, so its checksums differ from the ones in the checkout.
const FAKE_CHECKSUMS_DOWNLOAD = `
if [ "$1 $2" = "release download" ]; then
  printf 'checksums of the published release\\n' > release-assets/SHA256SUMS
fi`;
// Named fake of `bun ./scripts/release/<script>`: prints the checksums a renderer is given.
const FAKE_RENDERER_BUN = argvRecorder(`
while [ "$#" -gt 1 ]; do
  if [ "$1" = "--sums" ]; then cat "$2"; fi
  shift
done`);

/**
 * Runs the shell steps of the tap or bucket job for 0.2.0 in order, in one working directory,
 * with `published` as the repository's stable releases.
 */
function runDistRepoJob(
  job: string,
  published: readonly string[]
): { output: string; calls: string[] } {
  const { jobs } = Bun.YAML.parse(releaseWorkflow) as {
    jobs: Record<string, { steps: ScriptStep[] }>;
  };
  const dir = makeDir('release-dist-repo-');
  let output = '';
  let calls: string[] = [];
  for (const { if: condition, run } of jobs[job]?.steps ?? []) {
    if (run === undefined) continue;
    if (condition !== undefined) {
      // The one condition these jobs use: an output of the release check is empty.
      expect(condition).toBe("steps.current.outputs.newer == ''");
      const outputs = readFileSync(join(dir, 'github-output'), 'utf8').split('\n');
      if (!outputs.includes('newer=')) continue;
    }
    const step = runStepScript(run, {
      dir,
      env: { VERSION: '0.2.0', REPO: 'example/mangostudio', GH_TOKEN: 'fake' },
      bin: { gh: fakeReleasesGh(published, FAKE_CHECKSUMS_DOWNLOAD), bun: FAKE_RENDERER_BUN },
    });
    expect(step.exitCode, step.output).toBe(0);
    output += step.output;
    calls = step.argv;
  }
  return { output, calls };
}

describe.each(['homebrew', 'scoop'])('the %s job', (job) => {
  test('renders the checksums of the published release, not of a second build', () => {
    const { output, calls } = runDistRepoJob(job, ['v0.1.1', 'v0.2.0']);

    expect(output).toContain('checksums of the published release');
    expect(output).not.toContain('checksums of this build');
    // The download is outside the build's own trust chain, so its provenance is checked.
    const verified = calls.findIndex((call) => call.startsWith('attestation|verify|'));
    const pushed = calls.findIndex((call) => call.includes('push-dist-repo.ts'));
    expect(verified, calls.join('\n')).toBeGreaterThan(-1);
    expect(verified).toBeLessThan(pushed);
  });

  test('pushes nothing for 0.2.0 once 0.2.1 is out, and says why', () => {
    const { output, calls } = runDistRepoJob(job, ['v0.2.0', 'v0.2.1']);

    expect(calls.filter((call) => call.includes('push-dist-repo.ts'))).toEqual([]);
    expect(output).toContain('::notice::v0.2.1 is a newer stable release than v0.2.0');
  });
});
