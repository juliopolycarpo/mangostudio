import { describe, expect, it } from 'bun:test';

import { messages as englishCoreMessages } from '@mangostudio/shared/i18n/en';
import { messages as englishGithubMessages } from '@mangostudio/shared/i18n/en-github';
import { messages as portugueseMessages } from '@mangostudio/shared/i18n/pt-BR';

import { githubWriteErrorMessage } from '@/features/github/lib/write-error-message';
import { ApiError } from '@/lib/utils';

const english = { ...englishCoreMessages.github, ...englishGithubMessages.github };

describe('githubWriteErrorMessage', () => {
  it('translates the reason the server recognised instead of showing its English text', () => {
    const error = new ApiError({
      error: 'The pull request could not be created. English reason.',
      code: 'GITHUB_WRITE_FAILED',
      details: { operation: 'create', reason: 'no-commits' },
    });

    expect(githubWriteErrorMessage(error, 'create', portugueseMessages.github)).toBe(
      'Não foi possível criar o pull request. A branch não tem commits que faltem na branch base.'
    );
    expect(githubWriteErrorMessage(error, 'create', english)).toBe(
      'The pull request could not be created. The branch has no commits that the base branch lacks.'
    );
  });

  it('names the write when there is no reason, or no answer at all', () => {
    const unexplained = new ApiError({ error: 'English', code: 'GITHUB_WRITE_FAILED' });
    const newerHub = new ApiError({
      error: 'English',
      code: 'GITHUB_WRITE_FAILED',
      details: { operation: 'checkout', reason: 'a-newer-reason' },
    });
    for (const error of [unexplained, newerHub, new TypeError('Failed to fetch')]) {
      expect(githubWriteErrorMessage(error, 'checkout', portugueseMessages.github)).toBe(
        'Não foi possível fazer checkout da branch do pull request.'
      );
    }
  });

  it('does not claim a change failed when only the read-back did', () => {
    const error = new ApiError({
      error: 'English',
      code: 'GITHUB_WRITE_FAILED',
      details: { operation: 'ready', reason: 'applied-unreadable' },
    });
    expect(githubWriteErrorMessage(error, 'ready', english)).toBe(
      english.writeReason['applied-unreadable']
    );
  });

  it('translates a refusal by the machine and keeps other server text', () => {
    const refused = new ApiError({ error: 'English', code: 'PERMISSION_DENIED' });
    expect(githubWriteErrorMessage(refused, 'ready', portugueseMessages.github)).toBe(
      portugueseMessages.github.createPr.readOnly
    );
    const missingChat = new ApiError({ error: 'Chat not found', code: 'NOT_FOUND' });
    expect(githubWriteErrorMessage(missingChat, 'ready', english)).toBe('Chat not found');
  });
});
