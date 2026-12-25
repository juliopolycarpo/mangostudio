/**
 * Prompt caching and provider compaction section. A provider that leaves no
 * choice about caching keeps only the compaction switch, so the heading names
 * what is actually there.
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
  form,
  onChange,
}: CacheSettingsSectionProps) {
  const { t } = useI18n(settingsMessages);
  const s = t.settings.providers;
  const cachingOffered = preferences.length > 0;

  return (
    <SettingsSection title={cachingOffered ? s.sectionCache : s.sectionCompaction}>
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

      <SettingToggle
        label={s.compaction}
        description={s.compactionHint}
        checked={form.providerCompactionEnabled ?? false}
        onChange={(providerCompactionEnabled) => onChange({ ...form, providerCompactionEnabled })}
      />
    </SettingsSection>
  );
}
