/**
 * Settings → Account: who is signed in, the password, the signed-in browsers and
 * the deletion of the account.
 */

import { useState } from 'react';

import { SettingsPage } from '@/components/settings/SettingsPage';
import { SettingsRow } from '@/components/settings/SettingsRow';
import { SettingsSection } from '@/components/settings/SettingsSection';
import { Button } from '@/components/ui/Button';
import { settingsMessages } from '@/features/settings/settings-i18n';
import { useI18n } from '@/hooks/use-i18n';
import { authClient } from '@/lib/auth-client';

import { AccountSessions } from './AccountSessions';
import { ChangePasswordDialog } from './ChangePasswordDialog';
import { DeleteAccountDialog } from './DeleteAccountDialog';

export function AccountSettingsPage() {
  const { t } = useI18n(settingsMessages);
  const s = t.settings.account;
  const user = authClient.useSession().data?.user;
  const [changingPassword, setChangingPassword] = useState(false);
  const [deleting, setDeleting] = useState(false);

  return (
    <SettingsPage title={s.title} description={s.description}>
      <SettingsSection>
        <SettingsRow label={s.nameLabel} layout="field">
          <span className="block break-words text-sm text-fg-muted sm:text-right">
            {user?.name}
          </span>
        </SettingsRow>
        <SettingsRow label={s.emailLabel} layout="field">
          <span className="block break-words text-sm text-fg-muted sm:text-right">
            {user?.email}
          </span>
        </SettingsRow>
        <SettingsRow label={s.passwordLabel} hint={s.passwordHint}>
          <Button variant="secondary" size="sm" onClick={() => setChangingPassword(true)}>
            {s.changePassword.open}
          </Button>
        </SettingsRow>
      </SettingsSection>

      <AccountSessions />

      <SettingsSection>
        <SettingsRow label={s.deletion.label} hint={s.deletion.hint}>
          <Button variant="subtle-danger" size="sm" onClick={() => setDeleting(true)}>
            {s.deletion.open}
          </Button>
        </SettingsRow>
      </SettingsSection>

      {changingPassword && (
        <ChangePasswordDialog
          email={user?.email ?? ''}
          onClose={() => setChangingPassword(false)}
        />
      )}
      {deleting && <DeleteAccountDialog onClose={() => setDeleting(false)} />}
    </SettingsPage>
  );
}
