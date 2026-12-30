import { Megaphone, X } from 'lucide-react';
import { useState } from 'react';

import { Button } from '@/components/ui/Button';
import { Callout } from '@/components/ui/Callout';
import { settingsMessages } from '@/features/settings/settings-i18n';
import { useI18n } from '@/hooks/use-i18n';
import { readBrowserStorage, writeBrowserStorage } from '@/lib/browser-storage';
import { ICON_MD } from '@/lib/icon-sizes';

const dismissalKey = (connectorId: string) => `mango.chatgpt-promo-dismissed:${connectorId}`;

/**
 * Dismissible announcement for the occasional ChatGPT promo message, drawn as
 * an info `Callout`. Dismissal is remembered per connector and per message, so
 * a new message shows up again while the dismissed one stays hidden.
 */
export function ChatGptPromoChip({
  connectorId,
  message,
}: {
  connectorId: string;
  message: string;
}) {
  const { t } = useI18n(settingsMessages);
  const [dismissedMessage, setDismissedMessage] = useState(() =>
    readBrowserStorage('localStorage', dismissalKey(connectorId))
  );

  if (dismissedMessage === message) return null;

  const dismiss = () => {
    setDismissedMessage(message);
    writeBrowserStorage('localStorage', dismissalKey(connectorId), message);
  };

  return (
    <Callout
      tone="info"
      icon={<Megaphone size={ICON_MD} />}
      action={
        <Button
          variant="subtle"
          size="icon-sm"
          onClick={dismiss}
          title={t.settings.connectors.chatgptPromoDismiss}
          aria-label={t.settings.connectors.chatgptPromoDismiss}
        >
          <X size={ICON_MD} />
        </Button>
      }
    >
      {message}
    </Callout>
  );
}
