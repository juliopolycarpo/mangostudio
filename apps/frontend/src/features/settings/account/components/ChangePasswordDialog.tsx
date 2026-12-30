import {
  isPasswordLengthValid,
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
} from '@mangostudio/shared/auth';
import { useState } from 'react';

import { SettingsRow } from '@/components/settings/SettingsRow';
import { Button } from '@/components/ui/Button';
import { Callout } from '@/components/ui/Callout';
import { Checkbox } from '@/components/ui/Checkbox';
import { Dialog } from '@/components/ui/Dialog';
import { Input } from '@/components/ui/Input';
import { useToast } from '@/components/ui/Toast';
import { settingsMessages } from '@/features/settings/settings-i18n';
import { useI18n } from '@/hooks/use-i18n';
import { formatMessage } from '@/lib/i18n-format';

import { PasswordChangeError, useChangePassword } from '../queries';

interface ChangePasswordDialogProps {
  /** Tells a password manager which entry the new password belongs to. */
  readonly email: string;
  readonly onClose: () => void;
}

type FieldErrors = Partial<Record<'current' | 'next' | 'repeat', string>>;

export function ChangePasswordDialog({ email, onClose }: ChangePasswordDialogProps) {
  const { t } = useI18n(settingsMessages);
  const s = t.settings.account.changePassword;
  const { toast } = useToast();
  const change = useChangePassword();

  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [repeat, setRepeat] = useState('');
  const [endOtherSessions, setEndOtherSessions] = useState(true);
  const [errors, setErrors] = useState<FieldErrors>({});
  const [failure, setFailure] = useState<string | null>(null);

  const lengthHint = formatMessage(s.lengthHint, {
    min: String(PASSWORD_MIN_LENGTH),
    max: String(PASSWORD_MAX_LENGTH),
  });

  const handleSubmit = () => {
    setFailure(null);
    const found: FieldErrors = {
      ...(current === '' && { current: s.currentRequired }),
      ...(!isPasswordLengthValid(next) && { next: lengthHint }),
      ...(repeat !== next && { repeat: s.mismatch }),
    };
    setErrors(found);
    if (Object.keys(found).length > 0) return;

    change.mutate(
      { currentPassword: current, newPassword: next, endOtherSessions },
      {
        onSuccess: () => {
          toast(endOtherSessions ? s.changedEverywhere : s.changed, 'success');
          onClose();
        },
        onError: (error) => {
          const code = error instanceof PasswordChangeError ? error.code : undefined;
          if (code === 'INVALID_PASSWORD') setErrors({ current: s.wrongCurrent });
          else setFailure(code === null ? t.auth.hubUnreachable : s.failed);
        },
      }
    );
  };

  const pending = change.isPending;

  return (
    <Dialog
      title={s.title}
      onClose={onClose}
      closeDisabled={pending}
      onSubmit={handleSubmit}
      notice={failure ? <Callout tone="danger">{failure}</Callout> : undefined}
      footer={
        <>
          <Button variant="secondary" disabled={pending} onClick={onClose}>
            {t.settings.account.cancel}
          </Button>
          <Button type="submit" loading={pending}>
            {pending ? s.submitting : s.submit}
          </Button>
        </>
      }
    >
      <input type="hidden" autoComplete="username" value={email} readOnly />
      <Input
        label={s.currentLabel}
        type="password"
        autoComplete="current-password"
        value={current}
        onChange={(event) => setCurrent(event.target.value)}
        error={errors.current}
      />
      <Input
        label={s.newLabel}
        type="password"
        autoComplete="new-password"
        value={next}
        onChange={(event) => setNext(event.target.value)}
        hint={lengthHint}
        error={errors.next}
      />
      <Input
        label={s.repeatLabel}
        type="password"
        autoComplete="new-password"
        value={repeat}
        onChange={(event) => setRepeat(event.target.value)}
        error={errors.repeat}
      />
      <SettingsRow as="label" label={s.endOthersLabel} hint={s.endOthersHint} className="px-0 py-0">
        <Checkbox
          checked={endOtherSessions}
          onChange={(event) => setEndOtherSessions(event.target.checked)}
        />
      </SettingsRow>
    </Dialog>
  );
}
