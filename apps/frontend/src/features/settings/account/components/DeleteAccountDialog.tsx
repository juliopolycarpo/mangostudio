import { ERROR_CODES } from '@mangostudio/shared/errors';
import { useState } from 'react';

import { Button } from '@/components/ui/Button';
import { Callout } from '@/components/ui/Callout';
import { Dialog } from '@/components/ui/Dialog';
import { Input } from '@/components/ui/Input';
import { useToast } from '@/components/ui/Toast';
import { settingsMessages } from '@/features/settings/settings-i18n';
import { useI18n } from '@/hooks/use-i18n';
import { formatList, formatMessage } from '@/lib/i18n-format';
import { ApiError } from '@/lib/utils';

import { useAccountDeletionPreview, useDeleteAccount } from '../queries';

interface DeleteAccountDialogProps {
  readonly onClose: () => void;
}

/** Says what goes and what stays, and deletes the account once the password is right. */
export function DeleteAccountDialog({ onClose }: DeleteAccountDialogProps) {
  const { t, locale } = useI18n(settingsMessages);
  const s = t.settings.account.deletion;
  const { toast } = useToast();
  const { data: preview } = useAccountDeletionPreview();
  const deletion = useDeleteAccount();
  const [password, setPassword] = useState('');
  const [passwordError, setPasswordError] = useState<string>();
  const [failure, setFailure] = useState<string | null>(null);

  const handleSubmit = () => {
    setFailure(null);
    setPasswordError(password === '' ? s.passwordRequired : undefined);
    if (password === '') return;
    deletion.mutate(password, {
      onSuccess: () => toast(s.deleted, 'success'),
      onError: (error) => {
        const code = error instanceof ApiError ? error.code : undefined;
        if (code === ERROR_CODES.WRONG_PASSWORD) setPasswordError(s.wrongPassword);
        else if (code === ERROR_CODES.ACCOUNT_KEY_NOT_REMOVED) setFailure(s.keyNotRemoved);
        else setFailure(code === ERROR_CODES.CONFLICT ? s.busy : s.failed);
      },
    });
  };

  // Until the login page replaces this one there is nothing left to do here.
  const pending = deletion.isPending || deletion.isSuccess;

  return (
    <Dialog
      title={s.title}
      description={s.description}
      onClose={onClose}
      closeDisabled={pending}
      onSubmit={handleSubmit}
      notice={failure ? <Callout tone="danger">{failure}</Callout> : undefined}
      footer={
        <>
          <Button variant="secondary" disabled={pending} onClick={onClose}>
            {t.settings.account.cancel}
          </Button>
          <Button type="submit" variant="danger" loading={pending}>
            {pending ? s.submitting : s.submit}
          </Button>
        </>
      }
    >
      {preview && preview.machines.length > 0 && (
        <Callout tone="info">
          {formatMessage(s.machines, { machines: formatList(preview.machines, locale) })}
        </Callout>
      )}
      {preview?.databaseCopies === 'deleted' && <Callout tone="info">{s.copiesDeleted}</Callout>}
      {preview?.databaseCopies === 'kept' && <Callout tone="info">{s.copiesKept}</Callout>}
      {preview?.signUpAfter === 'open' && <Callout tone="info">{s.signUpOpen}</Callout>}
      {preview?.signUpAfter === 'closed' && <Callout tone="warning">{s.signUpClosed}</Callout>}
      <Input
        label={s.passwordLabel}
        type="password"
        autoComplete="current-password"
        value={password}
        onChange={(event) => setPassword(event.target.value)}
        error={passwordError}
      />
    </Dialog>
  );
}
