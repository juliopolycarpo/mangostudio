import { describe, expect, it } from 'bun:test';

import {
  findingSeverity,
  findingTemplateParams,
  isQuietFinding,
  pathPosition,
} from '../../src/environments/finding-params';

describe('findingSeverity', () => {
  it.each(['not-found', 'version-below-minimum', 'version-below-minimum-for'] as const)(
    'fails %s about the tool in use',
    (code) => {
      expect(findingSeverity({ code, params: {} })).toBe('fail');
    }
  );

  it('warns when the analyzer marked a failing code as detail', () => {
    expect(
      findingSeverity({ code: 'version-below-minimum-for', params: {}, severity: 'info' })
    ).toBe('warn');
  });

  it('warns for a code that breaks nothing', () => {
    expect(findingSeverity({ code: 'multiple-versions', params: {} })).toBe('warn');
  });
});

describe('an absence from a runtime that marks none', () => {
  it.each([
    ['not-found', { runtime: 'fnm' }],
    ['not-found', { manager: 'nvm' }],
    ['cli-not-installed', { targetId: 'codex' }],
  ] as const)('is detail for an optional tool (%s %o)', (code, params) => {
    expect(isQuietFinding({ code, params })).toBe(true);
    expect(findingSeverity({ code, params })).toBe('warn');
  });

  it.each(['node', 'git'])('still fails a missing %s', (runtime) => {
    expect(findingSeverity({ code: 'not-found', params: { runtime } })).toBe('fail');
  });

  it('fails one the runtime marked warn, and a broken optional tool', () => {
    expect(
      findingSeverity({ code: 'not-found', params: { manager: 'nvm' }, severity: 'warn' })
    ).toBe('fail');
    expect(findingSeverity({ code: 'not-executable', params: { path: '/bin/codex' } })).toBe(
      'fail'
    );
  });
});

describe('findingTemplateParams', () => {
  const nameOf = (param: string, id: string) => `${param}:${id}`;

  it('names identifiers by their param and leaves plain values and LTS codes alone', () => {
    expect(
      findingTemplateParams(
        {
          code: 'version-below-minimum-for',
          params: { consumer: 'claude', version: '18.0.0', ltsStatus: 'end-of-life' },
        },
        nameOf
      )
    ).toEqual({ consumer: 'consumer:claude', version: '18.0.0', ltsStatus: 'end-of-life' });
  });

  it('counts PATH positions from one and keeps an index it cannot read', () => {
    expect(
      findingTemplateParams(
        {
          code: 'shadowed-by-earlier-path',
          params: { effectivePathIndex: '1', shadowedPathIndex: 'unknown' },
        },
        nameOf
      )
    ).toEqual({ effectivePathIndex: '2', shadowedPathIndex: 'unknown' });
    expect(pathPosition(0)).toBe(1);
  });

  it('uses the version manager as the subject when no runtime is named', () => {
    const code = 'not-found';
    expect(findingTemplateParams({ code, params: { manager: 'fnm' } }, nameOf).runtime).toBe(
      'manager:fnm'
    );
    expect(
      findingTemplateParams({ code, params: { manager: 'fnm', runtime: 'node' } }, nameOf).runtime
    ).toBe('runtime:node');
  });
});
