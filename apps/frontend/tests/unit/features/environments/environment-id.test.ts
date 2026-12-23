import { describe, expect, it } from 'bun:test';

import {
  ENVIRONMENT_ID_MAX_LENGTH,
  isEnvironmentIdMalformed,
  suggestEnvironmentId,
} from '../../../../src/features/environments/environment-id';

describe('suggestEnvironmentId', () => {
  it('turns a name into an id the form accepts', () => {
    expect(suggestEnvironmentId('  Build Box #1 ')).toBe('build-box-1');
    expect(suggestEnvironmentId('***')).toBe('');
  });

  it('leaves no trailing dash when the length limit cuts after one', () => {
    const suggested = suggestEnvironmentId(`${'a'.repeat(ENVIRONMENT_ID_MAX_LENGTH - 1)} tail`);
    expect(suggested).toBe('a'.repeat(ENVIRONMENT_ID_MAX_LENGTH - 1));
    expect(isEnvironmentIdMalformed(suggested)).toBe(false);
  });
});

describe('isEnvironmentIdMalformed', () => {
  it('flags what the schema refuses, but not a blank field', () => {
    expect(isEnvironmentIdMalformed('')).toBe(false);
    expect(isEnvironmentIdMalformed('build-01')).toBe(false);
    for (const id of ['Build', 'build_01', '-build', 'build-', 'a--b']) {
      expect(isEnvironmentIdMalformed(id), `(environment id): expected "${id}" refused`).toBe(true);
    }
  });
});
