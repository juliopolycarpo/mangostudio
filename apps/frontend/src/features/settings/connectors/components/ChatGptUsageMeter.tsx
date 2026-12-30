import type { ChatGptUsageSnapshot } from '@mangostudio/shared/connectors';
import type { Messages } from '@mangostudio/shared/i18n';

import { Callout } from '@/components/ui/Callout';
import { settingsMessages } from '@/features/settings/settings-i18n';
import { useI18n } from '@/hooks/use-i18n';
import { usePlural } from '@/hooks/use-plural';
import { formatMessage } from '@/lib/i18n-format';
import { cn } from '@/lib/utils';

import { computeBurnPace } from '../lib/usage-pace';

type ConnectorMessages = Messages['settings']['connectors'];
type UsageWindow = NonNullable<ChatGptUsageSnapshot['primary']>;

/** Snapshots older than this get an "updated … ago" hint on the meter. */
const STALE_HINT_MS = 5 * 60_000;

/** Compact duration for countdowns: "42m", "3h 20m", "6d 4h". */
export function formatCompactDuration(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    const restMinutes = minutes % 60;
    return restMinutes > 0 ? `${hours}h ${restMinutes}m` : `${hours}h`;
  }
  const days = Math.floor(hours / 24);
  const restHours = hours % 24;
  return restHours > 0 ? `${days}d ${restHours}h` : `${days}d`;
}

function windowLabel(window: UsageWindow, fallback: string, s: ConnectorMessages): string {
  if (window.windowMinutes === undefined) return fallback;
  const hours = window.windowMinutes / 60;
  if (hours >= 24) {
    return formatMessage(s.chatgptUsageWindowDays, { days: String(Math.round(hours / 24)) });
  }
  return formatMessage(s.chatgptUsageWindowHours, { hours: String(Math.round(hours)) });
}

function UsageWindowBar({
  window,
  fallbackLabel,
  s,
  now,
}: {
  window: UsageWindow;
  fallbackLabel: string;
  s: ConnectorMessages;
  now: number;
}) {
  const percent = Math.min(100, Math.max(0, window.usedPercent));
  const showReset = window.resetsAt !== undefined && window.resetsAt > now;
  const pace = computeBurnPace(window, now);
  const paceLabel =
    pace &&
    (pace.status === 'runningHot'
      ? pace.projectedExhaustionAt !== undefined && pace.projectedExhaustionAt > now
        ? `${s.chatgptPaceRunningHot} · ${formatMessage(s.chatgptPaceProjected, { time: formatCompactDuration(pace.projectedExhaustionAt - now) })}`
        : s.chatgptPaceRunningHot
      : s.chatgptPaceOnPace);
  const label = windowLabel(window, fallbackLabel, s);
  return (
    <div className="space-y-1">
      <div className="flex items-baseline justify-between gap-2 text-xs text-fg-muted">
        <span>{label}</span>
        <span>
          {formatMessage(s.chatgptUsageUsed, { percent: String(Math.round(percent)) })}
          {showReset &&
            ` · ${formatMessage(s.chatgptUsageResets, { time: formatCompactDuration((window.resetsAt as number) - now) })}`}
          {paceLabel && (
            <>
              {' · '}
              <span className={cn(pace?.status === 'runningHot' && 'text-warning')}>
                {paceLabel}
              </span>
            </>
          )}
        </span>
      </div>
      {/* Track and fill are tokens that hold in both themes: the fill is the
          accent's text variant (it clears 3:1 on a white surface, where the
          button fill does not) and turns to the danger colour near the limit.
          The percentage beside it is the signal; colour only confirms it. */}
      <div
        // eslint-disable-next-line jsx-a11y/prefer-tag-over-role -- The custom progress indicator exposes its value through ARIA.
        role="progressbar"
        aria-label={label}
        aria-valuenow={Math.round(percent)}
        aria-valuemin={0}
        aria-valuemax={100}
        className="h-1.5 overflow-hidden rounded-xs bg-stroke"
      >
        <div
          className={cn('h-full rounded-xs', percent >= 90 ? 'bg-danger' : 'bg-accent-fg')}
          style={{ width: `${percent}%` }}
        />
      </div>
    </div>
  );
}

/**
 * Compact plan-quota meter for a ChatGPT connector: window bars with reset
 * countdowns, plus reset-credit and pay-as-you-go credit lines when present.
 */
export function ChatGptUsageMeter({ usage }: { usage: ChatGptUsageSnapshot }) {
  const { t } = useI18n(settingsMessages);
  const plural = usePlural();
  const s = t.settings.connectors;
  const now = Date.now();

  const footer: string[] = [];
  if (usage.resetCredits && usage.resetCredits.availableCount > 0) {
    let line = plural(
      { one: s.chatgptUsageResetCreditsOne, other: s.chatgptUsageResetCreditsOther },
      usage.resetCredits.availableCount
    );
    if (usage.resetCredits.nextExpiresAt !== undefined && usage.resetCredits.nextExpiresAt > now) {
      line += ` · ${formatMessage(s.chatgptUsageResetCreditsNextExpiry, { time: formatCompactDuration(usage.resetCredits.nextExpiresAt - now) })}`;
    }
    footer.push(line);
  }
  if (usage.credits?.unlimited) {
    footer.push(s.chatgptUsageCreditsUnlimited);
  } else if (usage.credits?.balance !== undefined) {
    footer.push(
      formatMessage(s.chatgptUsageCreditsBalance, { balance: String(usage.credits.balance) })
    );
  }
  if (now - usage.capturedAt > STALE_HINT_MS) {
    footer.push(
      formatMessage(s.chatgptUsageUpdated, { time: formatCompactDuration(now - usage.capturedAt) })
    );
  }

  return (
    <div className="max-w-md space-y-3">
      {usage.limitReached && <Callout tone="warning">{s.chatgptUsageLimitReached}</Callout>}
      {usage.primary && (
        <UsageWindowBar
          window={usage.primary}
          fallbackLabel={s.chatgptUsagePrimaryFallback}
          s={s}
          now={now}
        />
      )}
      {usage.secondary && (
        <UsageWindowBar
          window={usage.secondary}
          fallbackLabel={s.chatgptUsageSecondaryFallback}
          s={s}
          now={now}
        />
      )}
      {footer.length > 0 && <p className="text-xs text-fg-muted">{footer.join(' · ')}</p>}
    </div>
  );
}
