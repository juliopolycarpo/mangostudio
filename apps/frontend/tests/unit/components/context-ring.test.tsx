import { describe, expect, it } from 'bun:test';

import { DEFAULT_CONTEXT_SETTINGS } from '@mangostudio/shared/app-settings';

import { ContextRing } from '@/components/ui/ContextRing';
import type { useAppState } from '@/hooks/use-app-state';
import { AppContext } from '@/lib/app-context';

import { render } from '../../support/harness/render';

describe('ContextRing', () => {
  it('renders the percentage text', () => {
    const { container } = render(<ContextRing ratio={0.75} />);
    expect(container.textContent).toContain('75');
  });

  it('renders 0% correctly', () => {
    const { container } = render(<ContextRing ratio={0} />);
    expect(container.textContent).toContain('0');
  });

  it('displays pct based on raw ratio', () => {
    const { container } = render(<ContextRing ratio={1.5} />);
    expect(container.textContent).toContain('150');
  });

  it.each([
    [0.86, 'stroke-warning'],
    [0.93, 'stroke-danger'],
    [0.98, 'stroke-danger'],
  ])('escalates %s of the window to %s by default', (ratio, stroke) => {
    const { container } = render(<ContextRing ratio={ratio} />);
    const arc = container.querySelector('svg circle:last-child')?.getAttribute('class');
    expect(arc).toBe(stroke);
  });

  // Mango is for the primary action, the current item and focus; a chat at 30%
  // of its window is none of them, and a mango arc sat a shade from `warning`.
  it.each([0.3, 0.75])('draws %s of the window in the text colour, not the accent', (ratio) => {
    const { container } = render(<ContextRing ratio={ratio} />);
    const arc = container.querySelector('svg circle:last-child')?.getAttribute('class');
    expect(arc).toBe('stroke-fg');
  });

  it("escalates at the user's warning threshold, not the default one", () => {
    // Only the field the ring reads: the rest of the app context is not under test.
    const app = {
      settings: {
        contextSettings: { ...DEFAULT_CONTEXT_SETTINGS, warningThreshold: 0.6 },
      },
    } as ReturnType<typeof useAppState>;
    const { container } = render(
      <AppContext value={app}>
        <ContextRing ratio={0.65} />
      </AppContext>
    );
    const arc = container.querySelector('svg circle:last-child')?.getAttribute('class');
    expect(arc).toBe('stroke-warning');
  });

  // The composer prints the figure beside the ring at a readable size, so it
  // asks the ring for the bare glyph.
  it('can draw the ring without a figure, as a smaller glyph', () => {
    const { container } = render(<ContextRing ratio={0.62} showValue={false} />);

    expect(container.textContent).not.toContain('62');
    expect(container.querySelector('span')).toBeNull();
    expect(container.querySelector('svg')?.getAttribute('width')).toBe('16');
  });

  it('draws the figure inside a 20px ring by default', () => {
    const { container } = render(<ContextRing ratio={0.62} />);

    expect(container.textContent).toContain('62');
    expect(container.querySelector('svg')?.getAttribute('width')).toBe('20');
  });

  /**
   * The regression that sent this back: at a tenth of an opacity the track
   * disappeared on the composer's tinted band, and with a 1px arc under it the
   * whole chip read as an empty gap until the chat passed ~15% of its window.
   * The track and the number are what carry a low value, so both are pinned.
   */
  it('stays visible at a percentage too small to draw an arc', () => {
    const { container } = render(<ContextRing ratio={0.02} />);

    const track = container.querySelector('svg circle:first-of-type');
    expect(track?.getAttribute('class')).toBe('stroke-stroke');
    expect(container.querySelector('span')?.className).toContain('text-fg');
    expect(container.textContent).toContain('2');
  });
});
