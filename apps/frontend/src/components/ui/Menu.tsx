import { Check } from 'lucide-react';
import { AnimatePresence } from 'motion/react';
import * as motion from 'motion/react-m';
import type { KeyboardEvent, MouseEvent as ReactMouseEvent, ReactNode } from 'react';
import { useLayoutEffect } from 'react';

import { useDismissable } from '@/hooks/use-dismissable';
import { ICON_MD } from '@/lib/icon-sizes';
import { useMotionPresets } from '@/lib/motion/use-motion-presets';

/** Props the caller must spread onto whatever element opens the menu. */
interface MenuTriggerProps {
  readonly onClick: () => void;
  readonly 'aria-haspopup': 'menu';
  readonly 'aria-expanded': boolean;
}

interface MenuProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  /** Rendered inside the positioning wrapper so the panel anchors to it. */
  readonly trigger: (props: MenuTriggerProps) => ReactNode;
  readonly align?: 'left' | 'right';
  readonly panelClassName?: string;
  readonly children: ReactNode;
}

const ITEM_SELECTOR = '[role="menuitem"]:not(:disabled), [role="menuitemcheckbox"]:not(:disabled)';

export function Menu({
  open,
  onOpenChange,
  trigger,
  align = 'right',
  // As wide as its longest entry, which a translation can make longer than the English.
  panelClassName = 'w-max min-w-56 max-w-[min(20rem,calc(100vw-2rem))]',
  children,
}: MenuProps) {
  const { containerRef, triggerRef, onKeyDown } = useDismissable(open, () => onOpenChange(false));
  const { popoverBelow } = useMotionPresets();

  // The caller draws the trigger, so it is found rather than given a ref.
  useLayoutEffect(() => {
    triggerRef.current =
      containerRef.current?.querySelector<HTMLButtonElement>('[aria-haspopup="menu"]') ?? null;
  });

  // Focus goes back when the menu closes, but an action needs it there already: a
  // dialog with an `autoFocus` control takes focus before that, and would give it back
  // to the removed item. Captured, to run before the action. A toggle leaves the menu
  // open, focus included.
  const handleClickCapture = (event: ReactMouseEvent<HTMLDivElement>) => {
    if ((event.target as Element).closest('[role="menuitem"]:not(:disabled)')) {
      triggerRef.current?.focus();
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!open) return;
    onKeyDown(event);
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;

    const items = Array.from(
      containerRef.current?.querySelectorAll<HTMLElement>(ITEM_SELECTOR) ?? []
    );
    if (items.length === 0) return;
    event.preventDefault();
    const current = items.indexOf(document.activeElement as HTMLElement);
    // Arrowing from the trigger enters the list from whichever end it points at.
    const next =
      event.key === 'ArrowDown'
        ? (current + 1) % items.length
        : current <= 0
          ? items.length - 1
          : current - 1;
    items[next]?.focus();
  };

  return (
    // eslint-disable-next-line jsx-a11y/no-static-element-interactions -- roving focus is delegated from the wrapper to the trigger and items it contains.
    <div ref={containerRef} className="relative" onKeyDown={handleKeyDown}>
      {trigger({
        onClick: () => onOpenChange(!open),
        'aria-haspopup': 'menu',
        'aria-expanded': open,
      })}
      <AnimatePresence>
        {open ? (
          <motion.div
            {...popoverBelow}
            role="menu"
            onClickCapture={handleClickCapture}
            className={`dropdown-panel absolute top-full mt-1 p-1 ${
              align === 'right' ? 'right-0' : 'left-0'
            } ${panelClassName}`}
          >
            {children}
          </motion.div>
        ) : null}
      </AnimatePresence>
    </div>
  );
}

interface MenuItemProps {
  readonly onSelect: () => void;
  readonly disabled?: boolean;
  readonly icon?: ReactNode;
  /** Renders the item as a checkable toggle that keeps the menu semantics. */
  readonly checked?: boolean;
  readonly tone?: 'default' | 'danger';
  readonly children: ReactNode;
}

export function MenuItem({
  onSelect,
  disabled = false,
  icon,
  checked,
  tone = 'default',
  children,
}: MenuItemProps) {
  // A checkable entry needs the checkbox role for `aria-checked` to be valid,
  // so the pair travels together instead of being set independently.
  const roleProps =
    checked === undefined
      ? ({ role: 'menuitem' } as const)
      : ({ role: 'menuitemcheckbox', 'aria-checked': checked } as const);

  return (
    <button
      type="button"
      {...roleProps}
      disabled={disabled}
      onClick={onSelect}
      className={`flex min-h-8 w-full cursor-pointer items-center gap-2 rounded-sm px-2 py-1 text-left text-sm transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
        tone === 'danger' ? 'text-danger hover:bg-danger-subtle' : 'text-fg hover:bg-fill-hover'
      }`}
    >
      {icon ? (
        <span className="flex size-4 shrink-0 items-center justify-center text-fg-muted">
          {icon}
        </span>
      ) : null}
      <span className="min-w-0 flex-1 break-words">{children}</span>
      {checked ? <Check size={ICON_MD} className="shrink-0 text-accent-fg" /> : null}
    </button>
  );
}

export function MenuSeparator() {
  return <hr className="-mx-1 my-1 h-px border-0 bg-stroke" />;
}
