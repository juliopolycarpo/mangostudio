/**
 * Tool configuration section for provider settings.
 */

import {
  MAX_TOOL_ITERATIONS_DEFAULT,
  MAX_TOOL_ITERATIONS_MAX,
  MAX_TOOL_ITERATIONS_MIN,
} from '@mangostudio/shared/app-settings';
import type { UpdateProviderRuntimeSettingsBody } from '@mangostudio/shared/provider-settings';

import { CommitNumberInput } from '@/components/settings/CommitNumberInput';
import { SettingsRow } from '@/components/settings/SettingsRow';
import { SettingsSection } from '@/components/settings/SettingsSection';
import { SettingToggle } from '@/components/settings/SettingToggle';
import { settingsMessages } from '@/features/settings/settings-i18n';
import { useI18n } from '@/hooks/use-i18n';
import { formatMessage } from '@/lib/i18n-format';

interface ToolSettingsSectionProps {
  /** Null hides the field: the provider takes no output limit. */
  maxOutputTokensLimit: number | null;
  toolUseSupported: boolean;
  parallelToolCallsSupported: boolean;
  form: UpdateProviderRuntimeSettingsBody;
  onChange: (form: UpdateProviderRuntimeSettingsBody) => void;
}

export function ToolSettingsSection({
  maxOutputTokensLimit,
  toolUseSupported,
  parallelToolCallsSupported,
  form,
  onChange,
}: ToolSettingsSectionProps) {
  const { t, locale } = useI18n(settingsMessages);
  const s = t.settings.providers;

  return (
    <SettingsSection title={s.sectionTools}>
      {toolUseSupported && (
        // A range of a thousand steps is not something a slider can set, so the
        // number field is the whole control. An unset value is shown as the
        // default and an untouched field commits nothing: tabbing through it must
        // not pin that default as an override.
        <SettingsRow
          label={s.maxToolIterations}
          hint={s.maxToolIterationsHint}
          htmlFor="tool-iterations"
        >
          <CommitNumberInput
            id="tool-iterations"
            min={MAX_TOOL_ITERATIONS_MIN}
            max={MAX_TOOL_ITERATIONS_MAX}
            clamp
            normalize={Math.trunc}
            value={form.maxToolIterations ?? MAX_TOOL_ITERATIONS_DEFAULT}
            onCommit={(maxToolIterations) => onChange({ ...form, maxToolIterations })}
          />
        </SettingsRow>
      )}

      {maxOutputTokensLimit !== null && (
        <SettingsRow
          label={s.maxOutputTokens}
          hint={formatMessage(s.maxOutputTokensHint, {
            limit: maxOutputTokensLimit.toLocaleString(locale),
          })}
          htmlFor="max-output-tokens"
        >
          <CommitNumberInput
            id="max-output-tokens"
            min={1}
            max={maxOutputTokensLimit}
            clamp
            normalize={Math.trunc}
            value={form.maxOutputTokens ?? ''}
            onCommit={(maxOutputTokens) => onChange({ ...form, maxOutputTokens })}
            onClear={() => onChange({ ...form, maxOutputTokens: null })}
            placeholder={s.maxOutputTokensPlaceholder}
          />
        </SettingsRow>
      )}

      {parallelToolCallsSupported && (
        <SettingToggle
          label={s.parallelToolCalls}
          description={s.parallelToolCallsHint}
          // Unset sends nothing, and the Responses API then allows parallel calls.
          checked={form.parallelToolCallsEnabled ?? true}
          onChange={(parallelToolCallsEnabled) => onChange({ ...form, parallelToolCallsEnabled })}
        />
      )}
    </SettingsSection>
  );
}
