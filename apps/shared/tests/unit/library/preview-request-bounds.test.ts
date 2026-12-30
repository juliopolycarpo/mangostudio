import { describe, expect, it } from 'bun:test';

import {
  PROPAGATION_PREVIEW_MAX_RESOURCES,
  PropagationPreviewRequestSchema,
  RemovalPreviewRequestSchema,
} from '@mangostudio/shared/library';
import Value from 'typebox/value';

const keys = (count: number) => Array.from({ length: count }, (_, index) => `skill:s-${index}`);
const machines = (count: number) => Array.from({ length: count }, (_, index) => `box-${index}`);

const REQUESTS = [
  [
    'propagation',
    PropagationPreviewRequestSchema,
    { resourceKeys: keys(1), targetLocationIds: ['claude-skills'] },
  ],
  [
    'removal',
    RemovalPreviewRequestSchema,
    { resourceKeys: keys(1), locationIds: ['claude-skills'] },
  ],
] as const;

describe.each(REQUESTS)('%s preview request', (_name, schema, request) => {
  // The wizards send every enabled machine and offer no way to leave one out.
  it.each([1, 16, 17, 200])('accepts %i machines', (count) => {
    expect(Value.Check(schema, { ...request, environmentIds: machines(count) })).toBe(true);
  });

  it('refuses an empty machine list', () => {
    expect(Value.Check(schema, { ...request, environmentIds: [] })).toBe(false);
  });

  it('takes resources up to the limit the browser announces', () => {
    const withResources = (count: number) => ({ ...request, resourceKeys: keys(count) });
    expect(Value.Check(schema, withResources(PROPAGATION_PREVIEW_MAX_RESOURCES))).toBe(true);
    expect(Value.Check(schema, withResources(PROPAGATION_PREVIEW_MAX_RESOURCES + 1))).toBe(false);
  });
});
