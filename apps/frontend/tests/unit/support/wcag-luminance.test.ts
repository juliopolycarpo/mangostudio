import { describe, expect, it } from 'bun:test';

import { relativeLuminance } from '../../support/harness/wcag-luminance';

describe('relativeLuminance', () => {
  it('runs from 0 for black to 1 for white and weighs green over blue', () => {
    expect(relativeLuminance('#000000')).toBe(0);
    expect(relativeLuminance('#ffffff')).toBeCloseTo(1);
    expect(relativeLuminance('#00ff00')).toBeGreaterThan(relativeLuminance('#0000ff'));
  });
});
