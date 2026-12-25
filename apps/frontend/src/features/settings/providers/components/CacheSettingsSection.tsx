/**
 * Prompt caching and provider compaction section. Each control shows only where
 * the provider's requests carry it, the heading names what is there, and a
 * provider with neither has no section.
 */

import type {
  PromptCachePreference,
  UpdateProviderRuntimeSettingsBody,
} from '@mangostudio/shared/provider-settings';

import { SettingsRow } from '@/components/settings/SettingsRow';
import { SettingsSection } from '@/components/settings/SettingsSection';
import { SettingToggle } from '@/components/settings/SettingToggle';
import { Select } from '@/components/ui/Select';
import { settingsMessages } from '@/features/settings/settings-i18n';
import { useI18n } from '@/hooks/use-i18n';

interface CacheSettingsSectionProps {
  /** The preferences the provider can honour; empty hides the control. */
  preferences: ReadonlyArray<PromptCachePreference>;
  alwaysOnForSomeModels?: boolean;
  /** False hides the compaction switch: nothing would read it. */
  compactionSupported: boolean;
  form: UpdateProviderRuntimeSettingsBody;
  onChange: (form: UpdateProviderRuntimeSettingsBody) => void;
}

const CACHE_LABEL_KEYS = {
  auto: 'cacheAuto',
  'stable-prefix': 'cacheStablePrefix',
  off: 'cacheOff',
} as const satisfies Record<PromptCachePreference, string>;

export function CacheSettingsSection({
  preferences,
  alwaysOnForSomeModels,
  compactionSupported,
  form,
  onChange,
}: CacheSettingsSectionProps) {
  const { t } = useI18n(settingsMessages);
  const s = t.settings.providers;
  const cachingOffered = preferences.length > 0;

  if (!cachingOffered && !compactionSupported) return null;
  const title = !cachingOffered
    ? s.sectionCompaction
    : compactionSupported
      ? s.sectionCache
      : s.sectionCacheOnly;

  return (
    <SettingsSection title={title}>
      {cachingOffered && (
        <SettingsRow
          label={s.cachePreference}
          hint={
            alwaysOnForSomeModels
              ? `${s.cachePreferenceHint} ${s.cacheAlwaysOnHint}`
              : s.cachePreferenceHint
          }
          layout="field"
        >
          <Select
            id="cache-preference"
            value={form.promptCachePreference ?? 'auto'}
            onChange={(value) =>
              onChange({ ...form, promptCachePreference: value as PromptCachePreference })
            }
            ariaLabel={s.cachePreference}
            options={preferences.map((value) => ({ value, label: s[CACHE_LABEL_KEYS[value]] }))}
          />
        </SettingsRow>
      )}

      {compactionSupported && (
        <SettingToggle
          label={s.compaction}
          description={s.compactionHint}
          checked={form.providerCompactionEnabled ?? false}
          onChange={(providerCompactionEnabled) => onChange({ ...form, providerCompactionEnabled })}
        />
      )}
    </SettingsSection>
  );
}
