/**
 * The shell every tool card shares.
 *
 * A tool reads the same wherever it appears: identity first — avatar, effective
 * name, the menu that renames it — then whatever that surface knows about it,
 * then the actions it offers. Cards differ in body, never in anatomy, so a card
 * is this component plus its content and the overview can render a denser one
 * without inventing a second look.
 */

import type { ToolIdentityKind } from '@mangostudio/shared/tool-identity';
import type { ReactNode } from 'react';

import type { ToolAvatarSize } from '@/components/ui/ToolAvatar';
import { cn } from '@/lib/utils';

import { ToolIdentityHeader } from '../identity/ToolIdentityHeader';
import { InstallPanel } from './InstallPanel';
import { InstallScope } from './InstallScope';

/**
 * The card surface itself: a flat `surface` fill and a hairline, no shadow.
 * Exported so panels that are card-shaped without being a tool — the health
 * rollup, the library snapshot — cannot drift away from the cards they sit
 * beside.
 */
export const TOOL_CARD_SURFACE = 'rounded-md border border-stroke bg-surface';

const DENSITY_CLASS = {
  comfortable: 'space-y-4 p-4 sm:p-6',
  compact: 'space-y-3 p-4',
} as const;

interface ToolCardProps {
  readonly kind: ToolIdentityKind;
  /** Wire id — a runtime id, agent target id, or version manager id. */
  readonly id: string;
  readonly fallbackName?: string;
  readonly avatarSize?: ToolAvatarSize;
  readonly subtitle?: ReactNode;
  /** Status affordances that sit opposite the name: health badge, probe. */
  readonly actions?: ReactNode;
  readonly children?: ReactNode;
  /** The row of actions that closes the card, so every card ends the same way. */
  readonly footer?: ReactNode;
  /** The machine the card's install buttons act on; omitted means the hub's own. */
  readonly environmentId?: string;
  readonly density?: keyof typeof DENSITY_CLASS;
  readonly testId: string;
  /**
   * The id hook this card is found by (`data-target-id`, `data-runtime-id`).
   * Tests key on these, so they are passed through rather than derived.
   */
  readonly dataAttributes?: Readonly<Record<`data-${string}`, string>>;
}

export function ToolCard({
  kind,
  id,
  fallbackName,
  avatarSize,
  subtitle,
  actions,
  children,
  footer,
  environmentId,
  density = 'comfortable',
  testId,
  dataAttributes,
}: ToolCardProps) {
  return (
    <article
      className={cn(TOOL_CARD_SURFACE, DENSITY_CLASS[density])}
      data-testid={testId}
      {...dataAttributes}
    >
      <ToolIdentityHeader
        kind={kind}
        id={id}
        fallbackName={fallbackName}
        avatarSize={avatarSize}
        density={density}
        subtitle={subtitle}
        actions={actions}
      />

      {/* The footer's buttons change with the tool's status, so the install they
          start belongs to the card. */}
      <InstallScope environmentId={environmentId}>
        {children}

        {footer ? (
          <footer className="flex flex-wrap items-center gap-2 empty:hidden">{footer}</footer>
        ) : null}
        <InstallPanel />
      </InstallScope>
    </article>
  );
}
