import type { ComponentProps } from 'react';

import { Callout } from '@/components/ui/Callout';
import type { FallbackNotice } from '@/features/generation/types';
import { useI18n } from '@/hooks/use-i18n';
import { formatMessage } from '@/lib/i18n-format';

import { CHAT_COLUMN_CLASS, CHAT_GUTTER_X_CLASS } from '../lib/chat-column';
import { ContextWarningCallout } from './ContextWarningCallout';

/**
 * The row every block above the composer sits in: the notices and the pinned
 * todos.
 *
 * One wrapper so a stack of them shares a left edge, a gap below and the
 * composer's own gutter ladder (`px-3 sm:px-4 md:px-6`) instead of each notice
 * guessing its own; the inner column is the one the transcript and the composer
 * use. The gap is below, not above: the transcript runs down to the first
 * notice's edge and the composer follows the last one by the same step.
 * Attributes pass through to the row, so a notice that is a live region as a
 * whole (rather than through its `Callout`) can say so.
 *
 * // Usage: <ChatDockNotice><Callout tone="info">…</Callout></ChatDockNotice>
 */
export function ChatDockNotice({ children, ...props }: Omit<ComponentProps<'div'>, 'className'>) {
  return (
    <div className={`${CHAT_GUTTER_X_CLASS} pb-3`} {...props}>
      <div className={CHAT_COLUMN_CLASS}>{children}</div>
    </div>
  );
}

interface ChatFallbackNoticeProps {
  readonly notice: FallbackNotice;
}

export function ChatFallbackNotice({ notice }: ChatFallbackNoticeProps) {
  const { t } = useI18n();

  return (
    <ChatDockNotice>
      <Callout
        tone="info"
        // eslint-disable-next-line jsx-a11y/prefer-tag-over-role -- The status live region announces changes without implying a calculation output.
        role="status"
        aria-live="polite"
      >
        {notice.to === 'replay'
          ? t.chat.fallback.toReplay
          : formatMessage(t.chat.fallback.generic, { from: notice.from, to: notice.to })}
      </Callout>
    </ChatDockNotice>
  );
}

interface ChatContextDecisionNoticeProps {
  readonly warningMessage: string;
  readonly isPending: boolean;
  /** Compact and New chat wait, for the model or for the reply; Continue does not. */
  readonly summaryActionsDisabled?: boolean;
  readonly onCompact: () => void;
  readonly onStartSummarizedChat: () => void;
  readonly onContinue: () => void;
}

export function ChatContextDecisionNotice({
  warningMessage,
  isPending,
  summaryActionsDisabled = false,
  onCompact,
  onStartSummarizedChat,
  onContinue,
}: ChatContextDecisionNoticeProps) {
  const { t } = useI18n();

  return (
    <ChatDockNotice>
      <ContextWarningCallout
        title={t.chat.context.title}
        detail={warningMessage}
        keepHistoryNote={t.chat.context.keepHistory}
        compactLabel={t.chat.context.compactAction}
        newChatLabel={t.chat.context.newChatAction}
        continueLabel={t.chat.context.continueAction}
        pendingLabel={t.chat.context.compactPending}
        isPending={isPending}
        summaryActionsDisabled={summaryActionsDisabled}
        onCompact={onCompact}
        onStartSummarizedChat={onStartSummarizedChat}
        onContinue={onContinue}
      />
    </ChatDockNotice>
  );
}
