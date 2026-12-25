/**
 * Consent surface for setup-over-ssh.
 *
 * Starting state is the current profile from health. Confirming runs
 * `setup --yes --json` on that machine; cancel sends nothing. While the choice
 * allows Shell, the single allowShellHonesty string says what that means.
 */

import type { RuntimeSetupBody } from '@mangostudio/shared/environments';
import type {
  RuntimeCapabilityAllow,
  RuntimeConsentProfile,
} from '@mangostudio/shared/runtime-home';
import {
  RUNTIME_CAPABILITY_KEYS,
  RUNTIME_CONSENT_PRESETS,
} from '@mangostudio/shared/runtime-home/values';
import { useState } from 'react';

import { SettingsSegmented } from '@/components/settings/SettingsSegmented';
import { Button } from '@/components/ui/Button';
import { Callout } from '@/components/ui/Callout';
import { Checkbox } from '@/components/ui/Checkbox';
import { Dialog } from '@/components/ui/Dialog';
import { environmentsMessages } from '@/features/environments/environments-i18n';
import { useI18n } from '@/hooks/use-i18n';
import { formatMessage } from '@/lib/i18n-format';

const PROFILES = [
  'full',
  'readonly',
  'none',
  'custom',
] as const satisfies readonly RuntimeConsentProfile[];

interface RuntimeConsentDialogProps {
  readonly machineName: string;
  readonly initialProfile: RuntimeConsentProfile;
  readonly initialAllow?: RuntimeCapabilityAllow;
  readonly isPending?: boolean;
  /** Why the last confirm failed. The dialog stays open, so it is said here. */
  readonly error?: string | null;
  readonly onConfirm: (input: RuntimeSetupBody) => void;
  readonly onCancel: () => void;
}

export function RuntimeConsentDialog({
  machineName,
  initialProfile,
  initialAllow,
  isPending = false,
  error = null,
  onConfirm,
  onCancel,
}: RuntimeConsentDialogProps) {
  const { t } = useI18n(environmentsMessages);
  const labels = t.environments.entities.runtime.consent;
  const [profile, setProfile] = useState<RuntimeConsentProfile>(initialProfile);
  const [allow, setAllow] = useState<RuntimeCapabilityAllow>(
    initialAllow ?? RUNTIME_CONSENT_PRESETS[initialProfile === 'custom' ? 'none' : initialProfile]
  );

  const selectProfile = (next: RuntimeConsentProfile) => {
    setProfile(next);
    if (next !== 'custom') setAllow(RUNTIME_CONSENT_PRESETS[next]);
  };

  return (
    <Dialog
      testId="runtime-consent-dialog"
      title={labels.title}
      description={formatMessage(labels.description, { name: machineName })}
      onClose={onCancel}
      closeDisabled={isPending}
      footer={
        <>
          <Button variant="secondary" onClick={onCancel} disabled={isPending}>
            {labels.cancel}
          </Button>
          <Button
            variant="primary"
            loading={isPending}
            onClick={() =>
              onConfirm(profile === 'custom' ? { profile: 'custom', allow } : { profile })
            }
          >
            {formatMessage(labels.confirm, { name: machineName })}
          </Button>
        </>
      }
    >
      {/* A disabled fieldset disables the segments inside it, so nothing moves
          while the setup request is in flight. */}
      <fieldset disabled={isPending} className="space-y-2 disabled:opacity-50">
        <legend className="text-sm font-medium text-fg">{labels.profileLabel}</legend>
        <SettingsSegmented
          ariaLabel={labels.profileLabel}
          value={profile}
          options={PROFILES.map((candidate) => ({
            value: candidate,
            label: t.environments.entities.permissions.profile[candidate],
          }))}
          onChange={selectProfile}
        />
      </fieldset>

      {profile === 'custom' ? (
        <fieldset className="space-y-2">
          <legend className="text-sm font-medium text-fg">{labels.allowLabel}</legend>
          <ul className="grid grid-cols-2 gap-2">
            {RUNTIME_CAPABILITY_KEYS.map((key) => (
              <li key={key}>
                <label className="flex min-h-8 items-center gap-2 rounded-sm bg-control px-2 text-sm text-fg">
                  <Checkbox
                    checked={allow[key]}
                    disabled={isPending}
                    onChange={(event) =>
                      setAllow((current) => ({ ...current, [key]: event.target.checked }))
                    }
                  />
                  {t.environments.entities.permissions.capabilities[key]}
                </label>
              </li>
            ))}
          </ul>
        </fieldset>
      ) : null}

      {allow.shell ? (
        <Callout tone="warning">{t.environments.entities.permissions.allowShellHonesty}</Callout>
      ) : null}

      {error ? (
        <Callout tone="danger" role="alert">
          {error}
        </Callout>
      ) : null}
    </Dialog>
  );
}
