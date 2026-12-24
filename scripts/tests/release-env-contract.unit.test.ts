import { describe, expect, test } from 'bun:test';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';

import { ROOT_DIR } from '../lib/config';
import { readText } from './support/read-text';
import { compositeActionFiles, workflowFiles } from './support/workflow-files';

type RequiredEnv = (command: string) => readonly string[];

const always =
  (...names: string[]): RequiredEnv =>
  () =>
    names;

/** `// Usage: hasFlag('bun ./pack-npm.ts --validate dist-npm', '--validate') // true` */
const hasFlag = (command: string, flag: string): boolean =>
  new RegExp(`(^|[\\s(])${RegExp.escape(flag)}(=|\\s|$)`).test(command);

/**
 * The environment each release script needs, given the command that calls it. A missing
 * VERSION is the dangerous one: `resolveReleaseVersion` then falls back to package.json and the
 * artifact carries the wrong version without an error.
 */
const REQUIRED_ENV: Readonly<Record<string, RequiredEnv>> = {
  'archive-assets.ts': always('VERSION'),
  'assemble-native-hubs.ts': always('RUNTIME_PROFILE', 'SOURCE_SHA', 'VERSION'),
  'audit-canary-publication.ts': always('REPO'),
  // Validation compares the profile against `--runtime-profile` instead.
  'distribution-manifest.ts': (command) => [
    'DISTRIBUTION_CHANNEL',
    'SOURCE_SHA',
    'VERSION',
    ...(hasFlag(command, '--validate') ? [] : ['RUNTIME_PROFILE']),
  ],
  'pack-npm.ts': (command) => (hasFlag(command, '--validate') ? [] : ['VERSION']),
  'promote-canary-tags.ts': always('REPO'),
  'publish-canary.ts': always('EXPECTED_RELEASE', 'REPO'),
  'push-dist-repo.ts': (command) =>
    [...command.matchAll(/--token-env\s+([A-Z0-9_]+)/g)].map(([, name]) => name),
  'stage-docker-ctx.ts': (command) => (hasFlag(command, '--release-assets') ? ['VERSION'] : []),
  'update-homebrew.ts': (command) => (hasFlag(command, '--version') ? [] : ['VERSION']),
  'update-scoop.ts': (command) => (hasFlag(command, '--version') ? [] : ['VERSION']),
  'verify-native-runtime.ts': always('PLATFORM', 'RUNTIME_PROFILE', 'SOURCE_SHA', 'VERSION'),
};

interface Step {
  readonly name?: string;
  readonly run?: string;
  readonly env?: object;
}

interface StepOwner {
  readonly env?: object;
  readonly steps?: readonly Step[];
}

interface WorkflowOrAction {
  readonly env?: object;
  readonly jobs?: Readonly<Record<string, StepOwner>>;
  readonly runs?: StepOwner;
}

interface Invocation {
  readonly releaseScript: string;
  readonly where: string;
  /** Required names that no env mapping or `NAME=value` prefix of the command sets. */
  readonly missing: readonly string[];
}

/**
 * The shell command that starts at `start`, with its continuation lines. A command that expands
 * an array (`"${args[@]}"`) takes its flags from the lines that fill it, so it gets the whole script.
 */
function commandAt(script: string, start: number): string {
  const command = /^(?:.*\\\n)*.*/.exec(script.slice(start))?.[0] ?? '';
  return command.includes('[@]') ? script : command;
}

/** Every release script a workflow or composite action runs, with the required env it lacks. */
function releaseInvocations(file: string, text: string): Invocation[] {
  const { env, jobs, runs } = Bun.YAML.parse(text) as WorkflowOrAction;
  const owners = Object.entries(jobs ?? { action: runs ?? {} });
  return owners.flatMap(([owner, { env: ownerEnv, steps = [] }]) =>
    steps.flatMap(({ name = 'unnamed', run = '', env: stepEnv }) => {
      const provided = new Set(Object.keys({ ...env, ...ownerEnv, ...stepEnv }));
      return [...run.matchAll(/^(.*)\.\/scripts\/release\/([\w-]+\.ts)\b/gm)].map(
        ({ index, 1: prefix, 2: releaseScript }) => {
          const inline = new Set([...prefix.matchAll(/\b([A-Z0-9_]+)=/g)].map(([, key]) => key));
          return {
            releaseScript,
            where: `${file} ${owner} step "${name}"`,
            missing: (REQUIRED_ENV[releaseScript]?.(commandAt(run, index)) ?? []).filter(
              (key) => !provided.has(key) && !inline.has(key)
            ),
          };
        }
      );
    })
  );
}

const missingEnv = (invocations: readonly Invocation[]): string[] =>
  invocations
    .filter(({ missing }) => missing.length > 0)
    .map(
      ({ where, releaseScript, missing }) =>
        `${where}: expected ${releaseScript} to receive ${missing.join(', ')} | received: unset`
    );

describe('release script environment', () => {
  test('every workflow and action sets the env its release scripts need', () => {
    const invocations = [...workflowFiles(), ...compositeActionFiles()].flatMap((file) =>
      releaseInvocations(file, readText(file))
    );
    expect(missingEnv(invocations)).toEqual([]);

    // Only a composite action runs the npm publish, so this proves the walk reaches those too.
    const files = invocations.filter(({ releaseScript }) => releaseScript === 'publish-npm.ts');
    expect(files.map(({ where }) => where).join('\n')).toContain('.github/actions/');

    // An entry nothing calls is stale, or the walk stopped reaching its caller.
    const reached = new Set(invocations.map(({ releaseScript }) => releaseScript));
    expect(
      Object.keys(REQUIRED_ENV).filter((releaseScript) => !reached.has(releaseScript)),
      'expected every REQUIRED_ENV script to be run by a workflow or action'
    ).toEqual([]);
  });

  test('every release script that reads required env has an entry naming it', () => {
    const undeclared = readdirSync(join(ROOT_DIR, 'scripts/release'))
      // Shared by update-homebrew.ts and update-scoop.ts, which have the entries.
      .filter((file) => file.endsWith('.ts') && file !== 'template-renderer.ts')
      .flatMap((file) => {
        const source = readText(`scripts/release/${file}`);
        const read = [...source.matchAll(/\brequiredEnv\('(\w+)'\)/g)].map(([, name]) => name);
        if (/\bresolveReleaseVersion\(/.test(source)) read.push('VERSION');
        // The one flag that adds a name; every other flag removes one.
        const declared = REQUIRED_ENV[file]?.('--release-assets') ?? [];
        return read.filter((name) => !declared.includes(name)).map((name) => `${file}: ${name}`);
      });
    expect(undeclared, 'expected each name in REQUIRED_ENV').toEqual([]);
  });

  test('env comes from the workflow, the job, the step or the command itself', () => {
    const workflow = (command: string) =>
      [
        'env: { VERSION: 1.0.0 }',
        'jobs:',
        '  probe:',
        '    env: { SOURCE_SHA: abc }',
        '    steps:',
        '      - name: Probe',
        '        env: { RUNTIME_PROFILE: canary }',
        `        run: ${command} ./scripts/release/verify-native-runtime.ts`,
      ].join('\n');
    expect(missingEnv(releaseInvocations('a.yml', workflow('PLATFORM="$platform" bun')))).toEqual(
      []
    );
    expect(missingEnv(releaseInvocations('a.yml', workflow('bun')))).toEqual([
      'a.yml probe step "Probe": expected verify-native-runtime.ts to receive PLATFORM | received: unset',
    ]);
  });

  test('flags are read from the command itself or the array it expands', () => {
    const missing = (...script: string[]) =>
      releaseInvocations(
        'a.yml',
        ['runs:', '  steps:', '    - run: |', ...script.map((line) => `        ${line}`)].join('\n')
      ).map((invocation) => invocation.missing);
    const pack = 'bun ./scripts/release/pack-npm.ts';
    expect(missing(pack)).toEqual([['VERSION']]);
    expect(missing(`${pack} \\`, '  --validate dist-npm')).toEqual([[]]);
    expect(missing('args=(--validate dist-npm)', `${pack} "\${args[@]}"`)).toEqual([[]]);
    // A neighbour's flag does not count.
    expect(missing(pack, `${pack} --validate dist-npm`)).toEqual([['VERSION'], []]);
  });
});
