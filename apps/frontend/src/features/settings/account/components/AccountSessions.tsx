import type { AccountSession } from '@mangostudio/shared/auth';
import { useState } from 'react';

import { SettingsRow } from '@/components/settings/SettingsRow';
import { SettingsSection } from '@/components/settings/SettingsSection';
import { SettingsLoadError, SettingsLoading } from '@/components/settings/SettingsStates';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import { useToast } from '@/components/ui/Toast';
import { settingsMessages } from '@/features/settings/settings-i18n';
import { useI18n } from '@/hooks/use-i18n';
import { formatMessage } from '@/lib/i18n-format';
import { resolveApiErrorMessage } from '@/lib/utils';

import { describeDevice } from '../device';
import { useAccountSessions, useEndAccountSessions } from '../queries';

/** The browsers signed in to the account, and the buttons that sign them out. */
export function AccountSessions() {
  const { t, locale } = useI18n(settingsMessages);
  const s = t.settings.account.sessions;
  const { toast } = useToast();
  const { data, error, isFetching, refetch } = useAccountSessions();
  const endSessions = useEndAccountSessions();
  const [toEnd, setToEnd] = useState<AccountSession | 'others' | null>(null);

  const deviceName = ({ userAgent }: AccountSession): string => {
    const { browser, system } = describeDevice(userAgent);
    if (browser && system) return formatMessage(s.deviceName, { browser, system });
    return browser ?? system ?? s.unknownDevice;
  };
  const day = (value: string) =>
    new Intl.DateTimeFormat(locale, { dateStyle: 'medium' }).format(new Date(value));
  const age = ({ createdAt, lastUsedAt }: AccountSession): string =>
    formatMessage(s.age, { signedIn: day(createdAt), lastUsed: day(lastUsedAt) });

  const confirmEnd = () => {
    if (!toEnd) return;
    endSessions.mutate(toEnd === 'others' ? 'others' : { id: toEnd.id }, {
      onSuccess: () => toast(toEnd === 'others' ? s.othersEnded : s.ended, 'success'),
      onError: (failure) => toast(resolveApiErrorMessage(failure, s.endFailed), 'error'),
      onSettled: () => setToEnd(null),
    });
  };

  const sessions = data?.sessions ?? [];

  return (
    <SettingsSection
      title={s.title}
      description={s.description}
      padded={!data}
      action={
        sessions.some(({ current }) => !current) ? (
          <Button variant="secondary" size="sm" onClick={() => setToEnd('others')}>
            {s.endOthers}
          </Button>
        ) : undefined
      }
    >
      {data ? null : error ? (
        <SettingsLoadError
          message={s.loadError}
          onRetry={() => void refetch()}
          retrying={isFetching}
        />
      ) : (
        <SettingsLoading count={2} />
      )}
      {sessions.map((session) => (
        <SettingsRow key={session.id} label={deviceName(session)} hint={age(session)}>
          {session.current ? (
            <Badge>{s.current}</Badge>
          ) : (
            <Button
              variant="subtle-danger"
              size="sm"
              aria-label={formatMessage(s.endLabel, { device: deviceName(session) })}
              onClick={() => setToEnd(session)}
            >
              {s.end}
            </Button>
          )}
        </SettingsRow>
      ))}

      {toEnd && (
        <ConfirmDialog
          title={toEnd === 'others' ? s.endOthersTitle : s.endTitle}
          description={toEnd === 'others' ? s.endOthersConfirm : s.endConfirm}
          entityName={toEnd === 'others' ? undefined : deviceName(toEnd)}
          confirmLabel={toEnd === 'others' ? s.endOthers : s.end}
          cancelLabel={t.settings.account.cancel}
          isPending={endSessions.isPending}
          onConfirm={confirmEnd}
          onCancel={() => setToEnd(null)}
        />
      )}
    </SettingsSection>
  );
}
