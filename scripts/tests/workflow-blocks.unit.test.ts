import { describe, expect, test } from 'bun:test';

import {
  extractStepBlock,
  extractStepBlocksUsing,
  extractTopLevelBlock,
  parseNeedsList,
  runScriptLines,
} from './support/workflow-blocks';
import { parseWithInputs, uploadPaths } from './support/workflow-files';

// Regression test for a real outage: a `needs: [a, b]` flow sequence wrapped
// onto its own line as `needs:\n  [\n    a,\n    b,\n  ]` (the shape a hand
// edit produced here, and the shape the YAML formatter is free to
// choose once a list passes the repo's 100-column lineWidth) broke
// parseNeedsList's old regex, which required the literal text "needs: ["
// with nothing but a single space in between. The old regex silently
// returned [] for that shape, which ci-gate.unit.test.ts read as "gate needs
// nothing" rather than failing loudly on a parse error.
describe('parseNeedsList', () => {
  test('reads a single-line flow sequence', () => {
    const block = '  gate:\n    needs: [a, b, c]\n    if: always()\n';
    expect(parseNeedsList(block)).toEqual(['a', 'b', 'c']);
  });

  test('reads the YAML formatter’s wrapped form, "needs: [" then items each on their own line', () => {
    const block = '  gate:\n    needs: [\n      a,\n      b,\n      c,\n    ]\n    if: always()\n';
    expect(parseNeedsList(block)).toEqual(['a', 'b', 'c']);
  });

  test('reads a hand-wrapped form with the opening bracket on its own line', () => {
    const block =
      '  gate:\n    needs:\n      [\n        a,\n        b,\n        c,\n      ]\n    if: always()\n';
    expect(parseNeedsList(block)).toEqual(['a', 'b', 'c']);
  });

  test('returns [] when the job has no needs key at all', () => {
    const block = '  changes:\n    runs-on: ubuntu-latest\n';
    expect(parseNeedsList(block)).toEqual([]);
  });
});

describe('extractTopLevelBlock', () => {
  const workflow = [
    'name: Demo',
    'concurrency:',
    '  group: demo',
    '  cancel-in-progress: false',
    'permissions: {}',
    'jobs:',
    '  build:',
    '    concurrency:',
    '      group: job-level',
  ].join('\n');

  test('reads the top-level mapping and never a job-level one with the same key', () => {
    const block = extractTopLevelBlock(workflow, 'concurrency');
    expect(block).toContain('cancel-in-progress: false');
    expect(block).not.toContain('job-level');
  });

  test('returns an empty block for an inline value or an absent key', () => {
    expect(extractTopLevelBlock(workflow, 'permissions')).toBe('');
    expect(extractTopLevelBlock(workflow, 'env')).toBe('');
  });
});

describe('extractStepBlock', () => {
  const job = [
    '    steps:',
    '      - name: Build',
    '        run: make',
    '      - uses: actions/upload-artifact@v4',
    '        with:',
    '          name: Build',
    '          path: out',
    '      - uses: actions/checkout@v4',
    '        name: Check out # why',
    '        with:',
    '          persist-credentials: false',
  ].join('\n');

  test('returns only the named step, whichever key order it was written in', () => {
    expect(extractStepBlock(job, 'Build')).toBe('      - name: Build\n        run: make\n');
    expect(extractStepBlock(job, 'Check out')).toContain('persist-credentials: false');
    expect(extractStepBlock(job, 'Check out')).not.toContain('run: make');
  });

  test('ignores a nested `name:` input that happens to equal the step name', () => {
    // The upload step's `with: name: Build` must not make "Build" ambiguous.
    expect(extractStepBlock(job, 'Build')).not.toContain('upload-artifact');
  });

  test('reads composite-action steps at indent 4', () => {
    const action = ['runs:', '  steps:', '    - name: Verify', '      run: true'].join('\n');
    expect(extractStepBlock(action, 'Verify', 4)).toContain('run: true');
  });

  test('throws naming the missing step and the steps it did find', () => {
    expect(() => extractStepBlock(job, 'Deploy')).toThrow(
      'expected exactly one step named "Deploy" | received: 0 of [Build, <unnamed>, Check out]'
    );
  });

  test('throws when two steps share the name instead of picking one', () => {
    const duplicated = `${job}\n      - name: Build\n        run: other`;
    expect(() => extractStepBlock(duplicated, 'Build')).toThrow('received: 2 of');
  });
});

describe('extractStepBlocksUsing', () => {
  const job = [
    '    steps:',
    '      - uses: github/codeql-action/init@abc # v4',
    '        with:',
    '          languages: rust',
    '      - uses: github/codeql-action/analyze@abc # v4',
    '        with:',
    '          category: rust',
    '      - name: Check',
    '        uses: ./.github/actions/local',
    '      - run: echo "uses: github/codeql-action/init@abc"',
  ].join('\n');

  test('matches the action exactly, not a longer action path sharing its prefix', () => {
    const [init, ...rest] = extractStepBlocksUsing(job, 'github/codeql-action/init');
    expect(rest).toEqual([]);
    expect(init).toContain('languages: rust');
    expect(init).not.toContain('category: rust');
  });

  test('finds uses written after the step name, and local actions without a ref', () => {
    expect(extractStepBlocksUsing(job, './.github/actions/local')).toHaveLength(1);
  });

  test('does not read the text of a run script as a uses line', () => {
    expect(extractStepBlocksUsing(job, 'github/codeql-action/init')).toHaveLength(1);
  });

  test('returns an empty list for an absent action', () => {
    expect(extractStepBlocksUsing(job, 'actions/checkout')).toEqual([]);
  });
});

describe('parsed workflow values', () => {
  test('run lines come from every step of a job or step block, trimmed and without blanks', () => {
    const block = [
      '    defaults:',
      '      run:',
      '        shell: bash',
      '    steps:',
      '      - run: |',
      '          # Script comments are script text.',
      '          echo first',
      '',
      '          echo last',
      '        env:',
      '          OUTSIDE: ignored',
      '      - { "run": "echo flow" }',
    ].join('\n');
    const lines = ['# Script comments are script text.', 'echo first', 'echo last', 'echo flow'];
    expect(runScriptLines(block)).toEqual(lines);
    expect(runScriptLines(`  build:\n${block}`)).toEqual(lines);
    expect(runScriptLines('      - name: Step\n        run: echo one')).toEqual(['echo one']);
  });

  test('with inputs are the strings the action receives, and an empty one is left out', () => {
    const step = [
      '      - uses: ./.github/actions/cache-scoped',
      '        with:',
      "          family: 'bun' # trailing comment",
      '          empty:',
      '          read-only: true',
      '          multiline: |',
      '            nested: text',
      '            line two',
      '          # Comments are not inputs.',
      '          "mode": "restore"',
      '        env:',
      '          OUTSIDE: ignored',
    ].join('\n');
    expect(parseWithInputs(step)).toEqual({
      family: 'bun',
      'read-only': 'true',
      multiline: 'nested: text\nline two\n',
      mode: 'restore',
    });
    expect(parseWithInputs('      - run: echo no inputs')).toEqual({});
  });

  test('upload paths are the lines of the path input, whatever its spelling', () => {
    const upload = (...path: string[]) =>
      [
        '      - uses: actions/upload-artifact@v7',
        '        with:',
        ...path,
        '          name: x',
      ].join('\n');
    const block = upload(
      '          path: |-',
      '            dist/app.tar.gz',
      '',
      '            # The action skips this line.',
      '            dist/checksums.txt'
    );
    expect(uploadPaths(block)).toEqual(['dist/app.tar.gz', 'dist/checksums.txt']);
    expect(uploadPaths(upload('          path: dist/app.zip # archive'))).toEqual(['dist/app.zip']);
    expect(uploadPaths(upload('          "path": "dist/app.zip"'))).toEqual(['dist/app.zip']);
    expect(uploadPaths(upload())).toEqual([]);
  });
});
