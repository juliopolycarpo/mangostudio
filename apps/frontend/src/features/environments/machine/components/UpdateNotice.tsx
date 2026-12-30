/**
 * What the update banner says and offers once there is a release to announce.
 * `UpdateBanner` decides whether to show it and loads this chunk only then.
 */

import type { MachineUpdateStatus } from '@mangostudio/shared/updates';
import { Link } from '@tanstack/react-router';
import { X } from 'lucide-react';

import { Button } from '@/components/ui/Button';
import { Callout } from '@/components/ui/Callout';
import { useI18n } from '@/hooks/use-i18n';
import { formatMessage } from '@/lib/i18n-format';
import { ICON_SM } from '@/lib/icon-sizes';

import { environmentsMessages } from '../../environments-i18n';
import { UpdateAction } from './UpdateAction';

export interface UpdateNoticeProps {
  readonly status: MachineUpdateStatus;
  readonly currentVersion: string;
  readonly latestVersion: string;
  readonly onDismiss: () => void;
}

export function UpdateNotice({
  status,
  currentVersion,
  latestVersion,
  onDismiss,
}: UpdateNoticeProps) {
  const { t } = useI18n(environmentsMessages);
  const m = t.environments.machine.update;

  return (
    <div className="shrink-0 px-4 py-3">
      <Callout
        tone="info"
        title={formatMessage(m.available, { latest: latestVersion, current: currentVersion })}
        action={
          <Button
            variant="subtle"
            size="sm"
            onClick={onDismiss}
            aria-label={m.dismissAria}
            data-testid="machine-update-banner-dismiss"
          >
            <X size={ICON_SM} />
            {m.dismiss}
          </Button>
        }
        data-testid="machine-update-banner"
      >
        <div className="flex flex-wrap items-center gap-3">
          <UpdateAction status={status} testId="machine-update-banner-action" />
          <Link
            to="/environments/machine"
            className="text-sm font-medium text-accent-fg hover:underline"
          >
            {m.details}
          </Link>
        </div>
      </Callout>
    </div>
  );
}
