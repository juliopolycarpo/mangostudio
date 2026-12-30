/**
 * Hook: in-app quota alerts for ChatGPT connectors. Watches the connector
 * usage snapshots as they refresh and toasts once per threshold crossing and
 * once per reset of a previously exhausted window. Observations live at module
 * scope so remounting the settings page never re-fires an alert; the threshold
 * is a per-device preference in localStorage.
 */

import type { Connector } from '@mangostudio/shared/connectors';
import { useCallback, useEffect, useState } from 'react';

import { useToast } from '@/components/ui/Toast';
import { settingsMessages } from '@/features/settings/settings-i18n';
import { useI18n } from '@/hooks/use-i18n';
import { readBrowserStorage, writeBrowserStorage } from '@/lib/browser-storage';
import { formatMessage } from '@/lib/i18n-format';

import {
  DEFAULT_USAGE_ALERT_THRESHOLD,
  detectUsageAlerts,
  EMPTY_USAGE_ALERT_STATE,
  type UsageAlertState,
  type UsageAlertThreshold,
} from '../lib/usage-alerts';

const STORAGE_KEY = 'mango.chatgpt-usage-alert-threshold';

let alertState: UsageAlertState = EMPTY_USAGE_ALERT_STATE;

function readStoredThreshold(): UsageAlertThreshold {
  switch (readBrowserStorage('localStorage', STORAGE_KEY)) {
    case 'off':
      return null;
    case '75':
      return 75;
    case '90':
      return 90;
    default:
      return DEFAULT_USAGE_ALERT_THRESHOLD;
  }
}

export function useChatGptUsageAlerts(connectors: Connector[]) {
  const { t } = useI18n(settingsMessages);
  const { toast } = useToast();
  const [threshold, setThreshold] = useState<UsageAlertThreshold>(readStoredThreshold);

  useEffect(() => {
    const { events, next } = detectUsageAlerts(alertState, connectors, threshold);
    alertState = next;

    const s = t.settings.connectors;
    for (const event of events) {
      const windowName =
        event.window === 'primary'
          ? s.chatgptUsagePrimaryFallback
          : s.chatgptUsageSecondaryFallback;
      if (event.kind === 'reset') {
        toast(
          formatMessage(s.chatgptAlertWindowReset, {
            name: event.connectorName,
            window: windowName,
          }),
          'success'
        );
      } else {
        toast(
          formatMessage(s.chatgptAlertThresholdCrossed, {
            name: event.connectorName,
            window: windowName,
            percent: String(Math.round(event.usedPercent)),
          }),
          'info'
        );
      }
    }
  }, [connectors, threshold, t, toast]);

  const updateThreshold = useCallback((value: UsageAlertThreshold) => {
    setThreshold(value);
    writeBrowserStorage('localStorage', STORAGE_KEY, value === null ? 'off' : String(value));
  }, []);

  return { threshold, updateThreshold };
}
