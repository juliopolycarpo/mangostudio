import { describe, expect, it } from 'bun:test';

import { en } from '@mangostudio/shared/i18n';

import {
  commitErrorMessage,
  generateErrorMessage,
} from '../../../../src/features/workspace/commit-error-message';
import { ApiError } from '../../../../src/lib/utils';

const labels = en.git.commit;

describe('commitErrorMessage', () => {
  it.each([
    ['SIGNING_FAILED', labels.signingFailed],
    ['SIGNING_KEY_LOCKED', labels.signingKeyLocked],
  ])('explains %s in the language of the reader, with what Git printed', (code, explanation) => {
    const stderr = "error: Couldn't load public key /home/ada/.ssh/id.pub";
    const error = new ApiError({ error: 'Not signed.', code, details: { stderr } });

    expect(commitErrorMessage(error, labels)).toBe(`${explanation}\n${stderr}`);
    expect(commitErrorMessage(new ApiError({ error: 'Not signed.', code }), labels)).toBe(
      explanation
    );
  });

  it('leaves other failures as they were', () => {
    const error = new ApiError({ error: 'The Git index is busy.', code: 'GIT_LOCKED' });

    expect(commitErrorMessage(error, labels)).toBe('The Git index is busy.');
    expect(commitErrorMessage(new Error('offline'), labels)).toBe(labels.error);
  });
});

describe('generateErrorMessage', () => {
  it.each([
    ['PROVIDER_ERROR', '401 Incorrect API key: [key]', '401 Incorrect API key: [key]'],
    ['GENERATION_EMPTY', 'The model returned an empty commit title.', labels.generateEmpty],
  ])('puts the reason of %s below the label', (code, error, reason) => {
    expect(generateErrorMessage(new ApiError({ error, code }), labels)).toBe(
      `${labels.generateError}\n${reason}`
    );
  });

  it('shows the label alone for a fault inside the hub', () => {
    const fault = new ApiError({ error: 'Commit message generation failed', code: 'INTERNAL' });

    expect(generateErrorMessage(fault, labels)).toBe(labels.generateError);
    expect(generateErrorMessage(new TypeError('Failed to fetch'), labels)).toBe(
      labels.generateError
    );
  });
});
