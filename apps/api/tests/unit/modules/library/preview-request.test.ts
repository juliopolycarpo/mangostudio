import { describe, expect, it } from 'bun:test';

import type { LibraryLocationStatus } from '@mangostudio/shared/library';
import { DEFAULT_PROFILE_ID } from '@mangostudio/shared/profiles';

import {
  parseRequestedEnvironments,
  parseRequestedLocations,
  parseRequestedResources,
  requireActiveProfileId,
  stateSlicesFor,
} from '../../../../src/modules/library/application/preview-request';

describe('requireActiveProfileId', () => {
  it('accepts an omitted or matching profile', () => {
    expect(requireActiveProfileId('user-1', undefined)).toBe(DEFAULT_PROFILE_ID);
    expect(requireActiveProfileId('user-1', DEFAULT_PROFILE_ID)).toBe(DEFAULT_PROFILE_ID);
  });

  it('refuses another profile with a 400', () => {
    expect(() => requireActiveProfileId('user-1', 'other')).toThrow(
      expect.objectContaining({ name: 'LibraryRequestError', status: 400 })
    );
  });
});

describe('requested resources, locations and environments', () => {
  it('deduplicates each list in request order', () => {
    expect([...parseRequestedResources(['skill:jq', 'skill:gh', 'skill:jq']).keys()]).toEqual([
      'skill:jq',
      'skill:gh',
    ]);
    expect(
      parseRequestedLocations(['mango-skills', 'claude-skills', 'mango-skills']).map(({ id }) => id)
    ).toEqual(['mango-skills', 'claude-skills']);
    expect(parseRequestedEnvironments(['box', 'local', 'box'])).toEqual(['box', 'local']);
  });

  it('refuses an unknown key or location with a 422 that names it', () => {
    expect(() => parseRequestedResources(['not-a-key'])).toThrow(
      expect.objectContaining({
        status: 422,
        message: 'Invalid library resource key: "not-a-key".',
      })
    );
    expect(() => parseRequestedLocations(['nowhere'])).toThrow(
      expect.objectContaining({ status: 422, message: 'Unknown library location: "nowhere".' })
    );
  });

  it('reads an omitted or empty environment list as Local', () => {
    expect(parseRequestedEnvironments(undefined)).toEqual(['local']);
    expect(parseRequestedEnvironments([])).toEqual(['local']);
  });
});

describe('stateSlicesFor', () => {
  it('keeps only the requested locations a machine reported', () => {
    const status = (id: string) => ({ id }) as unknown as LibraryLocationStatus;
    const [slice] = stateSlicesFor(
      [
        {
          environmentId: 'box',
          resources: [],
          statuses: new Map([
            ['claude-skills', status('claude-skills')],
            ['codex-skills', status('codex-skills')],
          ]),
        },
      ],
      parseRequestedLocations(['claude-skills', 'mango-skills'])
    );

    expect([...(slice?.statuses.keys() ?? [])]).toEqual(['claude-skills']);
  });
});
