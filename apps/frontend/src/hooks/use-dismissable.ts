/**
 * How a hand-rolled popover closes: a press anywhere outside it, or Escape
 * while focus is inside it.
 *
 * The composer grew five of these by hand (`ModelSelector`, `PermissionSelector`,
 * `RunnerSelector`, `McpComposerMenu`, `CapabilityInspector`), and they did not
 * agree: two closed on an outside press and ignored Escape, one did both, and
 * two did neither and could only be closed by their own trigger — so a panel
 * left open sat on top of the status line and the draft until you found the
 * button again. One hook means one gesture does one thing.
 *
 * Escape is handled on the container (`onKeyDown`), not on `document`, for the
 * same reason `Menu` and `useListboxSelect` do it that way: the innermost layer
 * is the one the user meant to dismiss. The container's handler stops the key
 * before it reaches a surrounding dialog's `document` listener, and it only
 * hears keys from inside itself, so an Escape typed in the textarea (the slash
 * palette's) or in a dialog opened from a popover is never swallowed.
 *
 * Whatever closed it, focus goes back to the trigger unless it is already on
 * something else: see {@link useFocusReturn}. `Menu` and `useListboxSelect` are
 * built on this hook, so there is one answer for every menu in the app.
 *
 * // Usage:
 * const { containerRef, triggerRef, onKeyDown } = useDismissable(open, () => setOpen(false));
 * <div ref={containerRef} onKeyDown={onKeyDown}><button ref={triggerRef} />…</div>
 */

import { type KeyboardEvent, type RefObject, useEffect, useLayoutEffect, useRef } from 'react';

import { isComposingKey } from '@/lib/keyboard';

type ElementRef = RefObject<HTMLElement | null>;

/**
 * Focuses `trigger` when focus is nowhere the person put it: in the popover that
 * is going away, or on something that merely surrounds the trigger. That is
 * `body` after the focused element was removed or a press landed on nothing, and
 * the panel of a `Dialog` after a press on its background.
 */
function returnLostFocus(trigger: HTMLElement | null, popover: readonly ElementRef[]): void {
  const active = document.activeElement;
  const isLost =
    !active ||
    active.contains(trigger) ||
    popover.some(({ current }) => current?.contains(active) === true);
  if (isLost) trigger?.focus({ preventScroll: true });
}

/**
 * Gives focus back to the trigger when a popover closes, for one that closes by
 * other means than {@link useDismissable}. A choice removes the row it was made
 * on, and focus would fall to `body`: Tab then starts at the top of the page, or
 * behind the dialog the popover is in.
 *
 * Focus stays where a choice or a press outside put it: in a dialog it opened,
 * the composer, another control. The container holds the trigger and the panel,
 * and nothing else that takes focus.
 *
 * // Usage: useFocusReturn(open, triggerRef, containerRef);
 */
export function useFocusReturn(
  open: boolean,
  triggerRef: ElementRef,
  ...popover: readonly ElementRef[]
): void {
  const wasOpen = useRef(open);
  // Before passive effects, so a dialog that opens with the same choice finds
  // focus on the trigger, and gives it back there when it closes.
  useLayoutEffect(() => {
    if (wasOpen.current && !open) returnLostFocus(triggerRef.current, popover);
    wasOpen.current = open;
  });
}

interface Dismissable<Container extends HTMLElement> {
  /** The element wrapping the trigger and its panel: a press outside it dismisses. */
  readonly containerRef: RefObject<Container | null>;
  /** The control that opens the panel, and gets focus back when it closes. */
  readonly triggerRef: RefObject<HTMLButtonElement | null>;
  /** For a panel rendered outside the container (a portal): a press in it is inside too. */
  readonly panelRef: RefObject<HTMLDivElement | null>;
  /** The container's `onKeyDown`: Escape closes the panel and keeps the key to itself. */
  readonly onKeyDown: (event: KeyboardEvent<HTMLElement>) => void;
}

export function useDismissable<Container extends HTMLElement = HTMLDivElement>(
  open: boolean,
  close: () => void
): Dismissable<Container> {
  const containerRef = useRef<Container>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  // Read through a ref so the listener keeps one identity per opening: callers
  // pass an inline closure, and re-registering on every render would churn it.
  const closeRef = useRef(close);
  closeRef.current = close;

  useFocusReturn(open, triggerRef, containerRef, panelRef);

  useEffect(() => {
    if (!open) return;
    function handlePointerDown(event: MouseEvent) {
      const target = event.target as Node;
      const isInside = containerRef.current?.contains(target) || panelRef.current?.contains(target);
      if (!isInside) closeRef.current();
      // The browser moves focus after this listener, and to `body` when the
      // press lands on nothing focusable. That goes for a heading or the padding
      // of the open panel too, where Escape would stop reaching the container.
      // On release, because focusing during the press ends a text selection.
      document.addEventListener('mouseup', () => returnLostFocus(triggerRef.current, []), {
        once: true,
      });
    }
    document.addEventListener('mousedown', handlePointerDown);
    return () => document.removeEventListener('mousedown', handlePointerDown);
  }, [open]);

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (!open || event.key !== 'Escape' || isComposingKey(event.nativeEvent)) return;
    event.stopPropagation();
    event.preventDefault();
    closeRef.current();
  };

  return { containerRef, triggerRef, panelRef, onKeyDown };
}
