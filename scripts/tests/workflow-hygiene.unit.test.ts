import { describe, expect, test } from 'bun:test';

import {
  installActionPinViolations,
  installActionTools,
  repositoryInstallActionTools,
} from './support/install-action-tools';
import { readText } from './support/read-text';
import { wholeFileWorkflowAssertions } from './support/whole-file-workflow-assertions';
import {
  extractJobBlock,
  extractJobBlocks,
  extractOnBlock,
  extractStepBlocks,
  extractStepBlocksUsing,
  extractTopLevelBlock,
  githubScripts,
  runScriptLines,
  sectionKeys,
} from './support/workflow-blocks';
import { compositeActionFiles, workflowFiles } from './support/workflow-files';

// Split so this file's own text cannot satisfy the scan it performs, the way
// security-workflows.unit.test.ts already does for `matrix.language`.
const EXPRESSION_OPEN = '$' + '{{';

// A job that calls a reusable workflow inherits the called workflow's own job
// timeouts, and GitHub rejects `timeout-minutes` on it outright. Anchored at
// indent 4 so a composite-action step's `uses:` cannot satisfy the match; the
// optional quote handles quoted YAML values.
const CALLS_REUSABLE_WORKFLOW = /^ {4}uses: ['"]?[.$]\/\.github\/workflows\//m;

// Anchored at indent 4 for the same reason: only a job-level key bounds the
// job. A step's `timeout-minutes` (indent 8) caps one step while the job keeps
// the 6-hour default, and a caller's `with:` may legitimately pass a
// `timeout-minutes` input through to the workflow it calls.
const JOB_TIMEOUT = /^ {4}timeout-minutes: \d+/m;

// Jobs that perform authenticated git network operations and therefore keep the
// checkout credential in `.git/config` for the rest of the job. Adding an entry
// is a security decision: every later step, including transitively installed
// tooling, can read the token. Each allowlisted checkout also carries a comment
// naming the step that needs it.
const CREDENTIAL_ALLOWLIST = new Set([
  '.github/workflows/pr-qa-report.yml::report',
  '.github/workflows/release.yml::prepare',
]);

// A step's `uses: actions/checkout@<sha>` line, in either the `- uses:` or the
// `name:`-first form.
const CHECKOUT_USES = /^\s*(?:-\s+)?uses:\s*actions\/checkout@/m;

// The setting as a real YAML key on its own line, never as free text: a step
// whose comment merely mentions `persist-credentials: false` while omitting the
// key would satisfy a substring match and inherit the token anyway.
function persistCredentials(value: 'false' | 'true'): RegExp {
  return new RegExp(`^\\s+persist-credentials: ${value}\\s*(?:#.*)?$`, 'm');
}

/** Every `actions/checkout` step block of a job, in declaration order. */
function checkoutSteps(jobBlock: string): string[] {
  return extractStepBlocks(jobBlock).filter((step) => CHECKOUT_USES.test(step));
}

/** Every `actions/checkout` line in a file, however the job or step is shaped. */
function checkoutLineCount(text: string): number {
  return text.split('\n').filter((line) => CHECKOUT_USES.test(line)).length;
}

describe('workflow hygiene', () => {
  test('bounds every job with an explicit timeout', () => {
    for (const file of workflowFiles()) {
      for (const { job, block } of extractJobBlocks(readText(file))) {
        if (CALLS_REUSABLE_WORKFLOW.test(block)) continue;
        expect(block, `${file} → ${job}`).toMatch(JOB_TIMEOUT);
      }
    }
  });

  test('leaves timeouts off reusable-workflow callers, which cannot set them', () => {
    // Keeps the exemption above auditable: a caller that grows a timeout is a
    // workflow GitHub will refuse to run, not a test to loosen.
    const callers: string[] = [];
    for (const file of workflowFiles()) {
      for (const { job, block } of extractJobBlocks(readText(file))) {
        if (!CALLS_REUSABLE_WORKFLOW.test(block)) continue;
        callers.push(`${file} → ${job}`);
        expect(block, `${file} → ${job}`).not.toMatch(JOB_TIMEOUT);
      }
    }
    expect(callers.length).toBeGreaterThan(0);
  });

  test('same-repository reusable workflow calls resolve from the workflow revision', () => {
    for (const file of workflowFiles()) {
      for (const { job, block } of extractJobBlocks(readText(file))) {
        if (!CALLS_REUSABLE_WORKFLOW.test(block)) continue;
        expect(block, `${file} → ${job}`).toMatch(/^ {4}uses: ['"]?\$\/\.github\/workflows\//m);
      }
    }
  });

  test('jobs that check out a selected source load its local actions', () => {
    type Step = { uses?: string; with?: { ref?: string } };
    const filesWithSelectedSourceActions = new Set<string>();
    const selectedRef = `${EXPRESSION_OPEN} inputs.source_sha `;
    for (const file of workflowFiles()) {
      const workflow = Bun.YAML.parse(readText(file)) as {
        jobs: Record<string, { steps?: Step[] }>;
      };
      for (const [job, { steps = [] }] of Object.entries(workflow.jobs)) {
        let checkoutRef: string | undefined;
        for (const step of steps) {
          if (step.uses?.startsWith('actions/checkout@')) checkoutRef = step.with?.ref;
          if (
            !checkoutRef?.startsWith(selectedRef) ||
            !step.uses?.match(/^[.$]\/\.github\/actions\//)
          )
            continue;
          filesWithSelectedSourceActions.add(file);
          expect(step.uses, `${file} → ${job}`).toStartWith('./.github/actions/');
        }
      }
    }
    expect([...filesWithSelectedSourceActions].sort()).toEqual([
      '.github/workflows/build.yml',
      '.github/workflows/distribution-build.yml',
      '.github/workflows/release-dry-run.yml',
      '.github/workflows/runtime-build.yml',
      '.github/workflows/runtime-probe.yml',
      '.github/workflows/smoke-binary.yml',
      '.github/workflows/smoke-container.yml',
    ]);
  });

  test('checkouts drop the Actions token unless the job does git network work', () => {
    let asserted = 0;
    for (const file of workflowFiles()) {
      const text = readText(file);
      let walked = 0;
      for (const { job, block } of extractJobBlocks(text)) {
        const steps = checkoutSteps(block);
        walked += steps.length;
        if (CREDENTIAL_ALLOWLIST.has(`${file}::${job}`)) continue;
        // Per step, never a byte window around the `uses:` line: a fixed slice
        // straddles neighbouring steps, so a checkout missing the setting could
        // be satisfied by the next one's text.
        for (const step of steps) {
          expect(step, `${file} → ${job}`).toMatch(persistCredentials('false'));
          asserted += 1;
        }
      }
      // The job and step walks key off exact indentation. A workflow written
      // outside that shape yields zero steps, so its checkouts would be exempt
      // from the policy while the suite stayed green — the omission this test
      // exists to catch. Per file, because one unreachable workflow cannot move
      // a repo-wide total off zero.
      expect(walked, `${file}: checkouts the step walk never reached`).toBe(
        checkoutLineCount(text)
      );
    }
    expect(asserted).toBeGreaterThan(0);
  });

  test('allowlisted jobs opt into the credential explicitly, never by default', () => {
    // No checkout anywhere relies on the action's persist-credentials default,
    // so `grep -rn persist-credentials .github/workflows/` reads as the full
    // policy and a new checkout cannot inherit the token by omission.
    for (const entry of CREDENTIAL_ALLOWLIST) {
      const [file, job] = entry.split('::');
      const steps = checkoutSteps(extractJobBlock(readText(file), job));
      // A stale entry — renamed or deleted job — must fail loudly rather than
      // silently exempting nothing.
      expect(steps.length, entry).toBeGreaterThan(0);
      for (const step of steps) {
        expect(step, entry).toMatch(persistCredentials('true'));
      }
    }
  });

  test('no composite action checks out the repository', () => {
    // The job-block walk above cannot see steps inside `.github/actions/*`.
    // Callers check out first (see setup-mango's description), so recording the
    // absence here keeps the gap a fact rather than an oversight.
    const files = compositeActionFiles();
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      expect(readText(file), file).not.toMatch(CHECKOUT_USES);
    }
  });

  test('no run: script interpolates a workflow expression', () => {
    // GitHub substitutes a `${{ }}` expression into the script *text* before
    // bash ever parses it, so a value carrying shell metacharacters — a tag
    // name, a PR title, an issue body — runs as code on the runner. Every such
    // value must reach the script through `env:` and be read as "$VAR", where
    // it is data. This holds repository-wide with no allowlist; an exemption
    // would need a value proven to be free of metacharacters, which is a claim
    // about GitHub's data, not about this repository.
    const offenders: string[] = [];
    for (const file of [...workflowFiles(), ...compositeActionFiles()]) {
      for (const { line, text } of runScriptLines(readText(file))) {
        if (text.includes(EXPRESSION_OPEN)) offenders.push(`${file}:${line}:${text.trimEnd()}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  test('no github-script script interpolates a workflow expression', () => {
    const offenders: string[] = [];
    for (const file of [...workflowFiles(), ...compositeActionFiles()]) {
      for (const { path, script } of githubScripts(readText(file))) {
        if (script.includes(EXPRESSION_OPEN)) offenders.push(`${file} → ${path}: ${script}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  test('github-script extraction reports unsafe source and preserves data bindings', () => {
    // These strings are fixture data only; no JavaScript is evaluated.
    const title = "'); throw new Error('fixture'); ('";
    const expression = `${EXPRESSION_OPEN} github.event.issue.title }}`;
    const fixture = [
      'jobs:',
      '  build:',
      '    steps:',
      '      - uses: actions/github-script@v8',
      '        with:',
      '          script: |',
      `            core.info('${expression}');`,
      `            // Syntax-breaking title: ${title}`,
      '        env:',
      `          TITLE: ${expression}`,
      '      - name: Inputs before uses',
      '        with:',
      `          script: core.info('${expression}')`,
      '        uses: "actions/github-script@pinned-sha" # pinned action',
      '      - uses: actions/github-script@v8',
      '        with:',
      '          script: >-',
      '            core.info(process.env.TITLE)',
      '          result-encoding: string',
      '        env:',
      `          TITLE: ${expression}`,
      '      - uses: other/action@v1',
      '        with:',
      `          script: ${expression}`,
      '      - run: |',
      '          - uses: actions/github-script@v8',
      '            with:',
      `              script: ${expression}`,
    ].join('\n');
    const scripts = githubScripts(fixture);
    expect(scripts.map(({ path }) => path)).toEqual([
      'jobs.build.steps[0]',
      'jobs.build.steps[1]',
      'jobs.build.steps[2]',
    ]);
    expect(
      scripts.filter(({ script }) => script.includes(EXPRESSION_OPEN)).map(({ path }) => path)
    ).toEqual(['jobs.build.steps[0]', 'jobs.build.steps[1]']);
    expect(scripts[0].script).toContain(`// Syntax-breaking title: ${title}`);
    expect(scripts[2].script).toBe('core.info(process.env.TITLE)');
  });

  test('github-script extraction handles composite actions and YAML scalar spellings', () => {
    const expression = `${EXPRESSION_OPEN} inputs.title }}`;
    const fixture = [
      'runs:',
      '  using: composite',
      '  steps:',
      `    - {uses: actions/github-script@v9, with: {script: "core.info('${expression}')"}}`,
      '    - uses: actions/github-script@v9',
      '      with:',
      '        "script": "core.info(',
      `          '${expression}')"`,
      '    - uses: actions/github-script-extra@v9',
      `      with: {script: "${expression}"}`,
      '    - uses: other/action@v1',
      `      with: {script: "${expression}"}`,
    ].join('\n');
    const scripts = githubScripts(fixture);
    expect(scripts.map(({ path }) => path)).toEqual(['runs.steps[0]', 'runs.steps[1]']);
    expect(scripts.every(({ script }) => script.includes(expression))).toBe(true);
  });

  for (const reference of [
    `${EXPRESSION_OPEN} 'actions/github-script@v9' }}`,
    `${EXPRESSION_OPEN} 'actions/github-script@refs/tags/it''s' }}`,
    'Actions/GitHub-Script@v9',
    'actions/github-script/.@v9',
    'actions/github-script/././@v9',
    'actions/github-script/dist/..@v9',
    'actions/github-script/../v9@v9',
    'actions/github-script/../v9@refs/tags/v9',
    `${EXPRESSION_OPEN} 'actions/github-script/.@v9' }}`,
  ]) {
    for (const [header, path] of [
      [['jobs:', '  build:', '    steps:'], 'jobs.build.steps[0]'],
      [['runs:', '  using: composite', '  steps:'], 'runs.steps[0]'],
    ] as const) {
      test(`github-script recognizes literal action reference ${reference} in ${path}`, () => {
        const expression = `${EXPRESSION_OPEN} github.event.issue.title }}`;
        const steps = [
          `      - uses: ${reference}`,
          '        with:',
          `          script: core.info('${expression}')`,
          `      - uses: ${EXPRESSION_OPEN} 'actions/github-script-extra@v9' }}`,
          '        with:',
          `          script: ${expression}`,
          `      - uses: ${EXPRESSION_OPEN} 'other/action@v1' }}`,
          '        with:',
          `          script: ${expression}`,
          '      - uses: actions/github-script/dist@v9',
          '        with:',
          `          script: ${expression}`,
        ];
        expect(githubScripts([...header, ...steps].join('\n'))).toEqual([
          { path, script: `core.info('${expression}')` },
        ]);
      });
    }
  }

  for (const input of ['SCRIPT', 'Script']) {
    for (const [header, path] of [
      [['jobs:', '  build:', '    steps:'], 'jobs.build.steps[0]'],
      [['runs:', '  using: composite', '  steps:'], 'runs.steps[0]'],
    ] as const) {
      test(`github-script input names ignore case: ${input} in ${path}`, () => {
        const expression = `${EXPRESSION_OPEN} github.event.issue.title }}`;
        const steps = [
          '      - uses: actions/github-script@v9',
          '        with:',
          `          ${input}: core.info('${expression}')`,
          '        env:',
          `          TITLE: ${expression}`,
          '      - uses: other/action@v1',
          '        with:',
          `          ${input}: ${expression}`,
        ];
        expect(githubScripts([...header, ...steps].join('\n'))).toEqual([
          { path, script: `core.info('${expression}')` },
        ]);
      });
    }
  }

  test('the expression scan reads block scalars, not just inline run: lines', () => {
    // The failure this guards against is silent: a walk that only matched
    // `run: <command>` on one line would report a clean repository while every
    // `run: |` script — the majority form here — went unread. Both forms are
    // asserted against a fixture, then the fixture's conclusion is checked
    // against a real workflow so the two cannot drift apart.
    const fixture = [
      'jobs:',
      '  build:',
      '    steps:',
      '      - name: Inline',
      '        run: echo inline',
      '      - name: Block',
      '        run: |',
      '          echo first',
      '',
      '          echo last',
      '        env:',
      '          NOT_SCRIPT: value',
      '      - run: echo bare',
      '        env:',
      '          ALSO_NOT_SCRIPT: value',
    ].join('\n');

    expect(runScriptLines(fixture).map(({ line }) => line)).toEqual([5, 8, 10, 13]);

    // A `- run:` step's own `env:` block sits deeper than the list marker; only
    // reading the indent of the `run:` key keeps it out of the script.
    expect(runScriptLines(fixture).map(({ text }) => text.trim())).not.toContain(
      'ALSO_NOT_SCRIPT: value'
    );

    // Split for the same reason release-workflows.unit.test.ts splits its own
    // shell expansions: Bun lint reads `${...}` in a plain string as a template
    // literal someone forgot to tag.
    const shellTag = 'tag="v$' + '{VERSION}"';
    const release = runScriptLines(readText('.github/workflows/release.yml'));
    expect(release.map(({ text }) => text.trim())).toContain(shellTag);
  });

  test('the expression scan does not read a defaults.run mapping as script', () => {
    // `defaults.run` is the one place the Actions schema spells `run` as a
    // mapping, and `working-directory` legitimately takes an expression. Read as
    // script, a real workflow would be reported as a shell injection — a false
    // red with no way to silence it, since the scan carries no allowlist. Three
    // workflows already carry a `defaults.run` block; only the expression is new.
    const fixture = [
      'jobs:',
      '  build:',
      '    defaults:',
      '      # A comment here must not become the key `run:` is recognised by.',
      '      run:',
      '        # Windows PowerShell 5.1, not the runner default.',
      '        shell: powershell',
      `        working-directory: ${EXPRESSION_OPEN} inputs.dir }}`,
      '    steps:',
      '      - run: echo real',
    ].join('\n');

    expect(runScriptLines(fixture).map(({ line }) => line)).toEqual([10]);
  });

  test('a script that writes YAML is read as script, not as structure', () => {
    // A `run:` script that renders a workflow — a heredoc, a `cat >` — carries
    // its own `defaults:` and `run:` lines. Read as structure, the second one
    // re-opens the walk (or, after a `defaults:`, closes it), and every line of
    // the real script past that point goes unread. In a gate with no allowlist
    // that is a silent pass, which is the one outcome worse than a false red.
    const fixture = [
      'jobs:',
      '  build:',
      '    steps:',
      '      - run: |',
      "          cat > generated.yml <<'YAML'",
      '          defaults:',
      '            run:',
      '              shell: bash',
      '          YAML',
      `          echo "${EXPRESSION_OPEN} github.event.issue.title }}"`,
    ].join('\n');

    expect(runScriptLines(fixture).map(({ line }) => line)).toEqual([5, 6, 7, 8, 9, 10]);
  });

  test('pull-request workflows key concurrency on the PR number, not the SHA', () => {
    // Both blocks are matched as "the key line, then its indented body", so the
    // scan cannot run past `on:`/`concurrency:` into the rest of the workflow.
    const ON_BLOCK = /\non:\n(?:[ \t#].*\n)*/;
    const CONCURRENCY_BLOCK = /\nconcurrency:\n(?:[ \t#].*\n)*/;
    let checked = 0;
    for (const file of workflowFiles()) {
      const workflow = readText(file);
      const onBlock = workflow.match(ON_BLOCK)?.[0];
      if (!onBlock?.includes('\n  pull_request:\n')) continue;
      const concurrency = workflow.match(CONCURRENCY_BLOCK)?.[0];
      if (!concurrency) continue;
      checked += 1;
      expect(concurrency, file).toContain('github.event.pull_request.number');
      expect(concurrency, file).not.toContain('github.sha');
    }
    // Guards against the policy silently covering zero workflows.
    expect(checked).toBeGreaterThan(0);
  });

  // Pure diagnostics: cron or manual runs that no required check, Canary or
  // release step reads. They share one FIFO group so they wait for each other
  // instead of competing with pull request CI for the runner cap.
  const DIAGNOSTIC_WORKFLOWS = [
    '.github/workflows/protocol-fuzz.yml',
    '.github/workflows/randomized-order-nightly.yml',
  ];

  test('diagnostic workflows share one queued group and never cancel', () => {
    const received = workflowFiles()
      .filter((file) =>
        /^ {2}group: diagnostics$/m.test(extractTopLevelBlock(readText(file), 'concurrency'))
      )
      .sort();
    expect(received, 'workflows in the `diagnostics` group').toEqual(DIAGNOSTIC_WORKFLOWS);
    for (const file of DIAGNOSTIC_WORKFLOWS) {
      const concurrency = extractTopLevelBlock(readText(file), 'concurrency');
      // `queue: max` keeps up to 100 pending runs in order; the default keeps one.
      // GitHub rejects it next to `cancel-in-progress: true`, so the key is absent.
      expect(concurrency, `${file} concurrency block`).toMatch(/^ {2}queue: max$/m);
      expect(concurrency, `${file} concurrency block`).not.toContain('cancel-in-progress');
    }
  });

  test('diagnostic workflows run only on schedule or manual dispatch', () => {
    for (const file of DIAGNOSTIC_WORKFLOWS) {
      const triggers = sectionKeys(extractOnBlock(readText(file)));
      expect(
        triggers,
        `${file} triggers: expected only schedule and workflow_dispatch so no required check waits in the diagnostics queue`
      ).toEqual(['schedule', 'workflow_dispatch']);
    }
  });
});

// Every `taiki-e/install-action` tool, in every workflow and composite action. A
// bare name installs the newest release, so a tool release could change a gate's
// verdict (cargo-deny's advisory handling, a semver-checks diagnostic) on a
// commit nobody touched. Dependabot does not bump `tool:` strings: raising a pin
// is a manual edit, and `docs/reference/testing.md` lists the versions.
describe('install-action tools are pinned', () => {
  const INSTALL = 'uses: taiki-e/install-action@0123456789abcdef0123456789abcdef01234567 # v2.0.0';

  test('a repository-wide scan reaches every install-action step', () => {
    // The walk keys off exact step indentation; a step written outside that shape
    // would be exempt from the pin policy while the suite stayed green.
    expect(
      repositoryInstallActionTools().length,
      'expected at least one install-action tool | received none'
    ).toBeGreaterThan(0);
    const files = [
      ...workflowFiles().map((file) => ({ file, indent: 6 })),
      ...compositeActionFiles().map((file) => ({ file, indent: 4 })),
    ];
    for (const { file, indent } of files) {
      const text = readText(file);
      const written = text.match(/uses: taiki-e\/install-action@/g)?.length ?? 0;
      const reached = extractStepBlocksUsing(text, 'taiki-e/install-action', indent).length;
      expect(
        reached,
        `${file}: expected every install-action step reached by the walk (${written} written) | received: ${reached}`
      ).toBe(written);
    }
  });

  test('every tool carries an exact @x.y.z and no tool appears at two versions', () => {
    expect(installActionPinViolations(repositoryInstallActionTools())).toEqual([]);
  });

  test('installActionTools reads workflow and composite steps, comma lists and a missing tool', () => {
    const workflow = [
      'jobs:',
      '  lint:',
      '    steps:',
      `      - ${INSTALL}`,
      '        with:',
      '          tool: cargo-deny@0.22.0, cargo-fuzz@0.13.2',
      '      - uses: actions/checkout@abc',
      '        with:',
      '          tool: not-an-install',
      `      - ${INSTALL}`,
      '',
    ].join('\n');
    expect(installActionTools('w.yml', workflow, 6)).toEqual([
      { file: 'w.yml', entry: 'cargo-deny@0.22.0' },
      { file: 'w.yml', entry: 'cargo-fuzz@0.13.2' },
      { file: 'w.yml', entry: '' },
    ]);

    const composite = [
      'runs:',
      '  steps:',
      `    - ${INSTALL}`,
      '      with:',
      '        tool: cargo-zigbuild@0.24.1',
      '',
    ].join('\n');
    expect(installActionTools('a.yml', composite, 4)).toEqual([
      { file: 'a.yml', entry: 'cargo-zigbuild@0.24.1' },
    ]);
  });

  test('installActionPinViolations accepts exact pins and the same version in two files', () => {
    expect(
      installActionPinViolations([
        { file: 'a.yml', entry: 'cargo-deny@0.22.0' },
        { file: 'b.yml', entry: 'cargo-deny@0.22.0' },
      ])
    ).toEqual([]);
  });

  test('installActionPinViolations rejects bare, latest, ranged, prerelease and missing tools', () => {
    const received = [
      'cargo-deny',
      'cargo-deny@latest',
      'cargo-deny@0.22',
      'cargo-deny@^0.22.0',
      'cargo-deny@0.22.0-rc.1',
      '',
    ];
    const violations = installActionPinViolations(
      received.map((entry) => ({ file: 'a.yml', entry }))
    );
    expect(violations).toHaveLength(received.length);
    for (const entry of received) {
      expect(violations).toContain(
        `a.yml: expected tool: <name>@<major>.<minor>.<patch> | received: ${JSON.stringify(entry)}`
      );
    }
  });

  test('installActionPinViolations names a tool pinned at two versions', () => {
    expect(
      installActionPinViolations([
        { file: 'a.yml', entry: 'cargo-deny@0.22.0' },
        { file: 'b.yml', entry: 'cargo-deny@0.21.0' },
        { file: 'c.yml', entry: 'cargo-fuzz@0.13.2' },
      ])
    ).toEqual([
      'cargo-deny: expected one version across the repository | received: 0.22.0 (a.yml); 0.21.0 (b.yml)',
    ]);
  });
});

// The workflow policy tests that name a job or step in their titles. A positive
// toContain/toMatch over the whole file passes when the text sits in any other
// job, step or comment, so each fact is read through workflow-blocks.ts instead.
const SCOPED_WORKFLOW_TESTS = [
  'browser-smoke',
  'cache-policy',
  'ci-gate',
  'issue-triage',
  'nightly-distribution-health',
  'qa-workflows',
  'release-workflows',
  'security-workflows',
];

describe('workflow policy tests scope their assertions', () => {
  test('no positive toContain or toMatch runs over a whole workflow file', () => {
    const offenders: string[] = [];
    for (const name of SCOPED_WORKFLOW_TESTS) {
      const file = `scripts/tests/${name}.unit.test.ts`;
      for (const { line, subject, matcher } of wholeFileWorkflowAssertions(readText(file))) {
        offenders.push(`${file}:${line} expect(${subject}).${matcher}(...)`);
      }
    }
    // Name the way out so the failure is actionable: scope it, or say why it cannot be.
    expect(
      offenders,
      'whole-file assertions on workflow text: read the fact from extractJobBlock / extractStepBlock / extractOnBlock / extractTopLevelBlock, or add a `// whole-file: <reason>` comment above it'
    ).toEqual([]);
  });
});

/** Each `curl` command of a file, with its backslash-continued lines joined. */
function curlCommands(text: string): string[] {
  return text
    .replace(/\\\n\s*/g, ' ')
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('#') && /\bcurl -/.test(line))
    .map((line) => line.trim());
}

describe('CI downloads', () => {
  // A connection that stays open without sending held a job for its whole 20 minutes.
  test('every curl gives up on a connection that stalls', () => {
    const commands = [...workflowFiles(), ...compositeActionFiles()].flatMap((file) =>
      curlCommands(readText(file)).map((command) => ({ file, command }))
    );
    expect(commands.length, 'expected the scan to find curl commands').toBeGreaterThan(0);

    const unbounded = commands.filter(
      ({ command }) =>
        !command.includes('--connect-timeout ') || !/--(?:max-time|speed-time) \d+/.test(command)
    );
    expect(
      unbounded,
      'expected --connect-timeout, and --max-time or --speed-time, on every CI curl'
    ).toEqual([]);
  });
});
