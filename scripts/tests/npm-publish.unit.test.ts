import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  appendNpmPublishGithubOutputs,
  classifyPublishFailure,
  formatNpmPublishSummary,
  isMissingPackageViewResult,
  isNpmPublishOidcAvailable,
  isNpmPublishTokenPresent,
  type NpmCommandOptions,
  type NpmCommandResult,
  type NpmPublishLogger,
  type NpmPublishPackage,
  type NpmRunner,
  orderNpmPackageDirs,
  parseProvenancePolicy,
  type ProvenancePolicy,
  publishPackages,
  resolveNpmPublishAuth,
} from '../lib/npm-publish';
import { useScratchDirs } from './support/scratch-dirs';

const makeDir = useScratchDirs();

const PLATFORM_PACKAGE: NpmPublishPackage = {
  dir: '/dist/linux-x64',
  name: '@mangostudio/cli-linux-x64',
  version: '1.2.3',
};

const CLI_PACKAGE: NpmPublishPackage = {
  dir: '/dist/cli',
  name: 'mangostudio',
  version: '1.2.3',
};

interface NpmCall {
  readonly args: readonly string[];
  readonly cwd: string;
}

class FakeNpmRunner implements NpmRunner {
  readonly calls: NpmCall[] = [];

  constructor(private readonly responses: NpmCommandResult[]) {}

  run(args: readonly string[], options: NpmCommandOptions): Promise<NpmCommandResult> {
    this.calls.push({ args: [...args], cwd: options.cwd });
    const response = this.responses.shift();
    if (!response) throw new Error(`Unexpected npm call: ${args.join(' ')}`);
    return Promise.resolve(response);
  }
}

class FakeSleeper {
  readonly delays: number[] = [];

  sleep = (ms: number): Promise<void> => {
    this.delays.push(ms);
    return Promise.resolve();
  };
}

class CapturingLogger implements NpmPublishLogger {
  readonly messages: string[] = [];

  info(message: string): void {
    this.messages.push(message);
  }

  warn(message: string): void {
    this.messages.push(message);
  }
}

const ok = (stdout = ''): NpmCommandResult => ({ exitCode: 0, stdout, stderr: '' });
const fail = (stderr: string): NpmCommandResult => ({ exitCode: 1, stdout: '', stderr });
const missing = (): NpmCommandResult => fail('npm ERR! code E404\n404 Not Found');

/** What npm 11 prints before the upload of a `--provenance` publish, ahead of its error. */
const failAfterSigning = (...errorLines: string[]): NpmCommandResult =>
  fail(
    [
      'npm notice publish Signed provenance statement with source and build information from GitHub Actions',
      'npm notice publish Provenance statement published to transparency log: https://search.sigstore.dev/?logIndex=500',
      ...errorLines,
    ].join('\n')
  );

const SERVICE_UNAVAILABLE = [
  'npm error code E503',
  'npm error 503 Service Unavailable - PUT https://registry.npmjs.org/@mangostudio%2fcli-linux-x64',
];
const CONNECTION_RESET = ['npm error code ECONNRESET', 'npm error network socket hang up'];
const ALREADY_PUBLISHED = [
  'npm error code E403',
  'npm error 403 Forbidden - You cannot publish over the previously published versions: 1.2.3.',
];

/**
 * Stands in for the process environment the auth probes read. The tests pick what the
 * resolver sees; `resolveNpmPublishAuth` still runs on every real publish.
 */
class FakeNpmAuthEnvironment {
  oidcProbeCalls = 0;
  tokenProbeCalls = 0;

  constructor(private readonly environment: { readonly oidc: boolean; readonly token: boolean }) {}

  oidcAvailable = (): boolean => {
    this.oidcProbeCalls += 1;
    return this.environment.oidc;
  };

  tokenPresent = (): boolean => {
    this.tokenProbeCalls += 1;
    return this.environment.token;
  };
}

const publishWithFakes = (
  runner: FakeNpmRunner,
  packages: readonly NpmPublishPackage[] = [PLATFORM_PACKAGE],
  options: {
    readonly allowLegacyToken?: boolean;
    readonly auth?: FakeNpmAuthEnvironment;
    readonly dryRun?: boolean;
    readonly provenancePolicy?: ProvenancePolicy;
    readonly retryDelaysMs?: readonly number[];
  } = {}
) => {
  const sleeper = new FakeSleeper();
  const logger = new CapturingLogger();
  // Default environment: a legacy token the dispatch escape hatch allows, no OIDC.
  const auth = options.auth ?? new FakeNpmAuthEnvironment({ oidc: false, token: true });
  const result = publishPackages(packages, {
    allowLegacyToken: options.allowLegacyToken ?? true,
    oidcAvailable: auth.oidcAvailable,
    tokenPresent: auth.tokenPresent,
    dryRun: options.dryRun,
    logger,
    retryDelaysMs: options.retryDelaysMs ?? [10],
    runner,
    sleep: sleeper.sleep,
    provenancePolicy: options.provenancePolicy,
  });

  return { logger, result, sleeper };
};

describe('orderNpmPackageDirs', () => {
  test('keeps known platforms first and the wrapper last', () => {
    expect(orderNpmPackageDirs(['cli', 'windows-x64', 'linux-x64', 'darwin-arm64'])).toEqual([
      'linux-x64',
      'darwin-arm64',
      'windows-x64',
      'cli',
    ]);
  });
});

describe('parseProvenancePolicy', () => {
  test('accepts required, optional, and disabled', () => {
    expect(parseProvenancePolicy('required')).toBe('required');
    expect(parseProvenancePolicy('optional')).toBe('optional');
    expect(parseProvenancePolicy('disabled')).toBe('disabled');
  });

  test('rejects unknown policies', () => {
    expect(() => parseProvenancePolicy('maybe')).toThrow(/Invalid provenance policy/);
  });
});

describe('npm publish failure classification', () => {
  test('detects missing package responses from npm view', () => {
    expect(isMissingPackageViewResult(missing())).toBe(true);
    expect(
      isMissingPackageViewResult(
        fail('error: No version of "mangostudio" satisfying "1.2.3" found')
      )
    ).toBe(true);
  });

  test('classifies publish failures by retry behavior', () => {
    expect(classifyPublishFailure(fail('npm ERR! code E403 previously published'))).toBe(
      'conflict'
    );
    expect(classifyPublishFailure(fail('npm ERR! provenance attestation failed'))).toBe(
      'provenance'
    );
    expect(classifyPublishFailure(fail('npm ERR! code ECONNRESET socket hang up'))).toBe(
      'transient'
    );
    expect(classifyPublishFailure(fail('npm ERR! bad package'))).toBe('fatal');
  });
});

describe('resolveNpmPublishAuth', () => {
  test('prefers OIDC when available and legacy is not explicitly used', () => {
    expect(
      resolveNpmPublishAuth({
        allowLegacy: false,
        oidcAvailable: true,
        tokenPresent: false,
      })
    ).toBe('oidc');
    expect(
      resolveNpmPublishAuth({
        allowLegacy: false,
        oidcAvailable: true,
        tokenPresent: true,
      })
    ).toBe('oidc');
  });

  test('uses legacy-explicit only when legacy is allowed and a token is present', () => {
    expect(
      resolveNpmPublishAuth({
        allowLegacy: true,
        oidcAvailable: true,
        tokenPresent: true,
      })
    ).toBe('legacy-explicit');
  });

  test('falls back to OIDC when legacy is allowed but no token is present', () => {
    expect(
      resolveNpmPublishAuth({
        allowLegacy: true,
        oidcAvailable: true,
        tokenPresent: false,
      })
    ).toBe('oidc');
  });

  test('fails closed when neither OIDC nor an allowed legacy token is available', () => {
    expect(() =>
      resolveNpmPublishAuth({
        allowLegacy: false,
        oidcAvailable: false,
        tokenPresent: false,
      })
    ).toThrow(/authentication failed/);
    expect(() =>
      resolveNpmPublishAuth({
        allowLegacy: true,
        oidcAvailable: false,
        tokenPresent: false,
      })
    ).toThrow(/authentication failed/);
    expect(() =>
      resolveNpmPublishAuth({
        allowLegacy: false,
        oidcAvailable: false,
        tokenPresent: true,
      })
    ).toThrow(/authentication failed/);
  });
});

describe('npm publish OIDC detection', () => {
  test('detects GitHub Actions OIDC request env', () => {
    expect(
      isNpmPublishOidcAvailable({
        ACTIONS_ID_TOKEN_REQUEST_URL: 'https://example/actions/id-token',
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'secret',
      })
    ).toBe(true);
    expect(isNpmPublishOidcAvailable({})).toBe(false);
  });

  test('detects a non-empty NODE_AUTH_TOKEN', () => {
    expect(isNpmPublishTokenPresent({ NODE_AUTH_TOKEN: 'tok' })).toBe(true);
    expect(isNpmPublishTokenPresent({ NODE_AUTH_TOKEN: '' })).toBe(false);
    expect(isNpmPublishTokenPresent({})).toBe(false);
  });
});

describe('publishPackages auth reporting', () => {
  test('reports auth=oidc when OIDC env is present', async () => {
    const runner = new FakeNpmRunner([missing(), ok()]);
    const priorUrl = process.env.ACTIONS_ID_TOKEN_REQUEST_URL;
    const priorToken = process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
    process.env.ACTIONS_ID_TOKEN_REQUEST_URL = 'https://example/actions/id-token';
    process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN = 'secret';
    try {
      await expect(
        publishPackages([PLATFORM_PACKAGE], {
          logger: new CapturingLogger(),
          retryDelaysMs: [10],
          runner,
          sleep: () => Promise.resolve(),
        })
      ).resolves.toMatchObject({ auth: 'oidc', published: 1 });
    } finally {
      if (priorUrl === undefined) delete process.env.ACTIONS_ID_TOKEN_REQUEST_URL;
      else process.env.ACTIONS_ID_TOKEN_REQUEST_URL = priorUrl;
      if (priorToken === undefined) delete process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
      else process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN = priorToken;
    }
  });

  test('reports auth=oidc when the OIDC probe reports availability', async () => {
    const runner = new FakeNpmRunner([missing(), ok()]);
    const auth = new FakeNpmAuthEnvironment({ oidc: true, token: false });
    const { result } = publishWithFakes(runner, [PLATFORM_PACKAGE], {
      allowLegacyToken: false,
      auth,
    });

    await expect(result).resolves.toMatchObject({ auth: 'oidc', published: 1 });
    expect(auth.oidcProbeCalls).toBe(1);
  });

  test('reports auth=legacy-explicit only when the token is present and allowed', async () => {
    const runner = new FakeNpmRunner([missing(), ok()]);
    const auth = new FakeNpmAuthEnvironment({ oidc: true, token: true });
    const { result } = publishWithFakes(runner, [PLATFORM_PACKAGE], {
      allowLegacyToken: true,
      auth,
    });

    await expect(result).resolves.toMatchObject({ auth: 'legacy-explicit', published: 1 });
  });

  test('prefers OIDC over a present token when the legacy fallback is not allowed', async () => {
    const runner = new FakeNpmRunner([missing(), ok()]);
    const { result } = publishWithFakes(runner, [PLATFORM_PACKAGE], {
      allowLegacyToken: false,
      auth: new FakeNpmAuthEnvironment({ oidc: true, token: true }),
    });

    await expect(result).resolves.toMatchObject({ auth: 'oidc', published: 1 });
  });

  test.each([
    ['no credentials', { oidc: false, token: false }, true],
    ['a token the fallback does not allow', { oidc: false, token: true }, false],
  ])('fails closed before any npm call with %s', async (_label, environment, allowLegacyToken) => {
    const runner = new FakeNpmRunner([missing(), ok()]);
    const auth = new FakeNpmAuthEnvironment(environment);
    const { result } = publishWithFakes(runner, [PLATFORM_PACKAGE], { allowLegacyToken, auth });

    await expect(result).rejects.toThrow(/authentication failed/);
    expect(runner.calls).toHaveLength(0);
    // The resolver ran against both probes instead of being bypassed.
    expect(auth.oidcProbeCalls).toBe(1);
    expect(auth.tokenProbeCalls).toBe(1);
  });

  test('has no option that skips auth resolution', async () => {
    const runner = new FakeNpmRunner([missing(), ok()]);
    const auth = new FakeNpmAuthEnvironment({ oidc: false, token: false });
    const options = {
      allowLegacyToken: false,
      logger: new CapturingLogger(),
      oidcAvailable: auth.oidcAvailable,
      retryDelaysMs: [10],
      runner,
      sleep: () => Promise.resolve(),
      tokenPresent: auth.tokenPresent,
    };

    await expect(
      publishPackages([PLATFORM_PACKAGE], {
        ...options,
        // @ts-expect-error `authMode` was removed from NpmPublishOptions.
        authMode: 'oidc',
      })
    ).rejects.toThrow(/authentication failed/);
    expect(runner.calls).toHaveLength(0);
  });

  // release-dry-run.yml runs `publish-npm.ts --dry-run` with only
  // `contents: read` and no NPM_TOKEN, and the same command is documented for
  // local use, so a dry run must never demand publish credentials.
  test('a dry run needs no credentials and reports auth=not-published', async () => {
    const runner = new FakeNpmRunner([missing()]);
    const auth = new FakeNpmAuthEnvironment({ oidc: false, token: false });
    const { result } = publishWithFakes(runner, [PLATFORM_PACKAGE], {
      allowLegacyToken: false,
      auth,
      dryRun: true,
    });

    await expect(result).resolves.toMatchObject({
      auth: 'not-published',
      dryRun: 1,
      published: 0,
    });
  });

  test('already-published packages report auth=not-published whatever the credentials', async () => {
    const runner = new FakeNpmRunner([ok('1.2.3\n')]);
    const { result } = publishWithFakes(runner, [PLATFORM_PACKAGE], {
      auth: new FakeNpmAuthEnvironment({ oidc: true, token: false }),
    });

    await expect(result).resolves.toMatchObject({ auth: 'not-published', skipped: 1 });
  });
});

describe('publishPackages', () => {
  test('skips versions that already exist', async () => {
    const runner = new FakeNpmRunner([ok('1.2.3\n')]);
    const { result } = publishWithFakes(runner);

    await expect(result).resolves.toEqual({
      published: 0,
      skipped: 1,
      dryRun: 0,
      auth: 'not-published',
      provenance: { status: 'explicit' },
    });
    expect(runner.calls.map((call) => call.args[0])).toEqual(['view']);
  });

  test('publishes missing packages with provenance by default (required)', async () => {
    const runner = new FakeNpmRunner([missing(), ok()]);
    const { result } = publishWithFakes(runner);

    await expect(result).resolves.toEqual({
      published: 1,
      skipped: 0,
      dryRun: 0,
      auth: 'legacy-explicit',
      provenance: { status: 'explicit' },
    });
    expect(runner.calls[1].args).toEqual(['publish', '--access', 'public', '--provenance']);
  });

  test('publishes under a dist-tag when one is provided', async () => {
    const runner = new FakeNpmRunner([missing(), ok()]);
    const sleeper = new FakeSleeper();
    const auth = new FakeNpmAuthEnvironment({ oidc: true, token: false });
    await publishPackages([PLATFORM_PACKAGE], {
      distTag: 'canary',
      logger: new CapturingLogger(),
      oidcAvailable: auth.oidcAvailable,
      retryDelaysMs: [10],
      runner,
      sleep: sleeper.sleep,
      tokenPresent: auth.tokenPresent,
    });

    // --tag precedes --provenance, and the default path (no distTag) stays bare.
    expect(runner.calls[1].args).toEqual([
      'publish',
      '--access',
      'public',
      '--tag',
      'canary',
      '--provenance',
    ]);
  });

  test('omits scoped access flags for the unscoped wrapper', async () => {
    const runner = new FakeNpmRunner([missing(), ok()]);
    const { result } = publishWithFakes(runner, [CLI_PACKAGE]);

    await expect(result).resolves.toEqual({
      published: 1,
      skipped: 0,
      dryRun: 0,
      auth: 'legacy-explicit',
      provenance: { status: 'explicit' },
    });
    expect(runner.calls[1].args).toEqual(['publish', '--provenance']);
  });

  test('retries transient publish failures before succeeding', async () => {
    const runner = new FakeNpmRunner([missing(), fail('ECONNRESET socket hang up'), ok()]);
    const { result, sleeper } = publishWithFakes(runner);

    await expect(result).resolves.toEqual({
      published: 1,
      skipped: 0,
      dryRun: 0,
      auth: 'legacy-explicit',
      provenance: { status: 'explicit' },
    });
    expect(runner.calls.map((call) => call.args[0])).toEqual(['view', 'publish', 'publish']);
    expect(sleeper.delays).toEqual([10]);
  });

  test.each([
    ['a 503', SERVICE_UNAVAILABLE],
    ['a connection reset', CONNECTION_RESET],
  ])('retries %s that follows the provenance notices', async (_label, errorLines) => {
    const runner = new FakeNpmRunner([missing(), failAfterSigning(...errorLines), ok()]);
    const { result, sleeper } = publishWithFakes(runner, [PLATFORM_PACKAGE], {
      provenancePolicy: 'optional',
    });

    await expect(result).resolves.toMatchObject({
      published: 1,
      provenance: { status: 'explicit' },
    });
    expect(runner.calls[2].args).toEqual(['publish', '--access', 'public', '--provenance']);
    expect(sleeper.delays).toEqual([10]);
  });

  test('re-checks npm view after a conflict that follows the provenance notices', async () => {
    const runner = new FakeNpmRunner([
      missing(),
      failAfterSigning(...ALREADY_PUBLISHED),
      ok('1.2.3\n'),
    ]);
    const { result } = publishWithFakes(runner);

    await expect(result).resolves.toMatchObject({
      published: 1,
      provenance: { status: 'explicit' },
    });
    expect(runner.calls.map((call) => call.args[0])).toEqual(['view', 'publish', 'view']);
  });

  test('still reports a registry provenance rejection, with the notices in the error', async () => {
    const runner = new FakeNpmRunner([
      missing(),
      failAfterSigning(
        'npm error code E422',
        'npm error 422 Unprocessable Entity - Error verifying sigstore provenance bundle'
      ),
    ]);
    const { result, sleeper } = publishWithFakes(runner);

    await expect(result).rejects.toThrow(
      /Signed provenance statement[\s\S]*Error verifying sigstore provenance bundle/
    );
    expect(sleeper.delays).toEqual([]);
  });

  test('re-checks npm view after a version conflict', async () => {
    const runner = new FakeNpmRunner([
      missing(),
      fail('npm ERR! code E403 previously published'),
      ok('1.2.3\n'),
    ]);
    const { result, sleeper } = publishWithFakes(runner);

    await expect(result).resolves.toEqual({
      published: 1,
      skipped: 0,
      dryRun: 0,
      auth: 'legacy-explicit',
      provenance: { status: 'explicit' },
    });
    expect(runner.calls.map((call) => call.args[0])).toEqual(['view', 'publish', 'view']);
    expect(sleeper.delays).toEqual([]);
  });

  test('required policy never retries without provenance', async () => {
    const runner = new FakeNpmRunner([
      missing(),
      fail('npm ERR! provenance is not supported for this run'),
    ]);
    const { result } = publishWithFakes(runner, [PLATFORM_PACKAGE], {
      provenancePolicy: 'required',
    });

    await expect(result).rejects.toThrow(/npm publish failed/);
    expect(runner.calls.map((call) => call.args)).toEqual([
      ['view', '@mangostudio/cli-linux-x64@1.2.3', 'version'],
      ['publish', '--access', 'public', '--provenance'],
    ]);
  });

  test('optional policy falls back to non-provenance publish when npm rejects provenance', async () => {
    const runner = new FakeNpmRunner([
      missing(),
      fail('npm ERR! provenance is not supported for this run'),
      ok(),
      missing(),
      ok(),
    ]);
    const { result } = publishWithFakes(runner, [PLATFORM_PACKAGE, CLI_PACKAGE], {
      provenancePolicy: 'optional',
    });

    await expect(result).resolves.toEqual({
      published: 2,
      skipped: 0,
      dryRun: 0,
      auth: 'legacy-explicit',
      provenance: {
        status: 'dropped',
        package: '@mangostudio/cli-linux-x64@1.2.3',
      },
    });
    expect(runner.calls[1].args).toEqual(['publish', '--access', 'public', '--provenance']);
    expect(runner.calls[2].args).toEqual(['publish', '--access', 'public']);
    expect(runner.calls[4].args).toEqual(['publish']);
  });

  test('summarizes disabled provenance without passing the flag', async () => {
    const runner = new FakeNpmRunner([missing(), ok()]);
    const { result } = publishWithFakes(runner, [PLATFORM_PACKAGE], {
      provenancePolicy: 'disabled',
    });

    await expect(result).resolves.toEqual({
      published: 1,
      skipped: 0,
      dryRun: 0,
      auth: 'legacy-explicit',
      provenance: { status: 'disabled' },
    });
    expect(runner.calls[1].args).toEqual(['publish', '--access', 'public']);
  });

  test('formats the provenance outcome for the CLI summary', () => {
    expect(
      formatNpmPublishSummary({
        published: 2,
        skipped: 1,
        dryRun: 0,
        auth: 'legacy-explicit',
        provenance: { status: 'dropped', package: '@mangostudio/cli-linux-x64@1.2.3' },
      })
    ).toBe(
      'npm publish complete: 2 published, 1 skipped, 0 dry-run. Auth: legacy-explicit. Provenance: dropped at @mangostudio/cli-linux-x64@1.2.3.'
    );
  });

  test('dry-run prints the pending publish without publishing', async () => {
    const runner = new FakeNpmRunner([missing()]);
    const { logger, result } = publishWithFakes(runner, [PLATFORM_PACKAGE], { dryRun: true });

    await expect(result).resolves.toEqual({
      published: 0,
      skipped: 0,
      dryRun: 1,
      auth: 'not-published',
      provenance: { status: 'explicit' },
    });
    expect(runner.calls.map((call) => call.args[0])).toEqual(['view']);
    expect(logger.messages.join('\n')).toContain('would publish @mangostudio/cli-linux-x64@1.2.3');
  });

  test('fails with the last registry error when no publish retry makes the version visible', async () => {
    const runner = new FakeNpmRunner([
      missing(),
      fail('ETIMEDOUT'),
      fail('npm ERR! 503 Service Unavailable'),
      missing(),
    ]);
    const { result, sleeper } = publishWithFakes(runner, [PLATFORM_PACKAGE], {
      retryDelaysMs: [5],
    });

    await expect(result).rejects.toThrow(
      /remains unpublished after retry exhaustion\.\n.*503 Service Unavailable/
    );
    expect(sleeper.delays).toEqual([5]);
  });

  test.each([
    ['transient', 'npm ERR! 503 Service Unavailable'],
    ['conflict', 'npm ERR! code E403 previously published'],
  ])(
    'keeps the %s publish error when the registry cannot be asked either',
    async (_kind, reason) => {
      const runner = new FakeNpmRunner([missing(), fail(reason), fail('VIEW ETIMEDOUT')]);
      const { result } = publishWithFakes(runner, [PLATFORM_PACKAGE], { retryDelaysMs: [] });

      const message = await result.then(String, String);
      expect(message).toContain(reason);
      expect(message).toContain('VIEW ETIMEDOUT');
    }
  );

  test('writes auth and provenance to GITHUB_OUTPUT', () => {
    const dir = makeDir('npm-publish-out-');
    const outputPath = join(dir, 'github_output');
    appendNpmPublishGithubOutputs(
      {
        published: 1,
        skipped: 0,
        dryRun: 0,
        auth: 'oidc',
        provenance: { status: 'explicit' },
      },
      outputPath
    );
    expect(readFileSync(outputPath, 'utf8')).toBe('auth=oidc\nprovenance=explicit\n');
  });
});

test('optional provenance does not retry fatal authentication failure because diagnostics mention OIDC', async () => {
  const runner = new FakeNpmRunner([
    missing(),
    {
      ...fail('npm error code ENEEDAUTH'),
      diagnostics: ['npm authentication: OIDC client operation failed.'],
    },
  ]);
  const { result, sleeper, logger } = publishWithFakes(runner, [PLATFORM_PACKAGE], {
    provenancePolicy: 'optional',
  });
  await expect(result).rejects.toThrow('npm authentication: OIDC client operation failed.');
  expect(runner.calls).toHaveLength(2);
  expect(runner.calls[1]?.args).toContain('--provenance');
  expect(sleeper.delays).toEqual([]);
  expect(logger.messages.join('\n')).not.toContain('retrying without it');
});
