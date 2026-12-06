/**
 * The adopted-session marker names the vendor without an article before it.
 *
 * "a {vendor}" read well while every vendor began with a consonant; the
 * Antigravity CLI made it "a Antigravity CLI session".
 */

import { describe, expect, it } from 'bun:test';

import { SystemEventMarker } from '@/features/chat/components/SystemEventMarker';

import { render, screen } from '../../../support/harness/render';

describe('SystemEventMarker', () => {
  it('names an adopted Antigravity CLI session without "a Antigravity"', () => {
    render(<SystemEventMarker event="external_session_adopted" detail="antigravity" />);

    const marker = screen.getByText(/Antigravity CLI/);
    expect(
      marker.textContent,
      `(adopted-session marker, antigravity): expected no "a Antigravity" | received ${JSON.stringify(marker.textContent)}`
    ).not.toMatch(/\ba Antigravity\b/);
  });
});
