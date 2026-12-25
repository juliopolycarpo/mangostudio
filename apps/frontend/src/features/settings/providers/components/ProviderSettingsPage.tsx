/**
 * Provider settings detail page.
 * Shows runtime controls for a single provider based on its descriptor.
 */

import type {
  ProviderRuntimeSettings,
  UpdateProviderRuntimeSettingsBody,
} from '@mangostudio/shared/provider-settings';
import { Link, useParams } from '@tanstack/react-router';
import { ArrowLeft } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';

import { SettingsPage } from '@/components/settings/SettingsPage';
import { SettingsLoadError, SettingsLoading } from '@/components/settings/SettingsStates';
import { Callout } from '@/components/ui/Callout';
import { Spinner } from '@/components/ui/Spinner';
import { useToast } from '@/components/ui/Toast';
import { settingsMessages } from '@/features/settings/settings-i18n';
import { useI18n } from '@/hooks/use-i18n';
import { formatMessage } from '@/lib/i18n-format';
import { ICON_SM } from '@/lib/icon-sizes';
import { useSendOnLeave } from '@/lib/page-leave';
import { changedFields, rebaseDraft } from '@/lib/rebase-draft';
import { resolveApiErrorMessage } from '@/lib/utils';

import { useProviderSettings, useUpdateProviderSettings } from '../hooks/use-provider-settings';
import { CacheSettingsSection } from './CacheSettingsSection';
import { ReasoningSettingsSection } from './ReasoningSettingsSection';
import { ToolSettingsSection } from './ToolSettingsSection';

const PROVIDER_SETTINGS_AUTOSAVE_MS = 300;

function areProviderSettingsEqual(
  left: UpdateProviderRuntimeSettingsBody | null,
  right: UpdateProviderRuntimeSettingsBody | null
): boolean {
  return JSON.stringify(left ?? {}) === JSON.stringify(right ?? {});
}

function formFromDescriptor(settings: ProviderRuntimeSettings): UpdateProviderRuntimeSettingsBody {
  return {
    thinkingEnabled: settings.thinkingEnabled,
    reasoningEffort: settings.reasoningEffort,
    // Null, not absent: an absent field is left out of the save, and the limit would stay.
    maxOutputTokens: settings.maxOutputTokens ?? null,
    maxToolIterations: settings.maxToolIterations,
    providerCompactionEnabled: settings.providerCompactionEnabled,
    promptCachePreference: settings.promptCachePreference,
    parallelToolCallsEnabled: settings.parallelToolCallsEnabled,
  };
}

/** The way back to the provider list, above the page title it belongs to. */
function BackToProviders({ label }: { label: string }) {
  return (
    <Link
      to="/settings/providers"
      className="-ml-2 inline-flex h-7 items-center gap-1.5 rounded-sm px-2 text-xs font-medium text-fg-muted transition-colors hover:bg-fill-hover hover:text-fg"
    >
      <ArrowLeft size={ICON_SM} />
      {label}
    </Link>
  );
}

export function ProviderSettingsPage() {
  const { provider } = useParams({ from: '/_authenticated/settings/providers/$provider' });
  const { t } = useI18n(settingsMessages);
  const { descriptor, isLoading, error, refetch } = useProviderSettings(provider);
  const s = t.settings.providers;

  if (isLoading) return <SettingsLoading shape="card" />;

  const loadError = error ? (
    <SettingsLoadError message={s.loadError} onRetry={() => void refetch()} />
  ) : null;
  if (!descriptor) return loadError;

  const providerName = t.providers[descriptor.provider] ?? descriptor.displayName;

  if (descriptor.deprecated) {
    return (
      <div className="space-y-6">
        <BackToProviders label={s.backToMenu} />
        <SettingsPage title={providerName}>
          <Callout tone="warning" title={s.deprecatedBadge}>
            {s.deprecatedNote}
          </Callout>
        </SettingsPage>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {loadError}
      <ProviderSettingsEditor
        key={provider}
        provider={provider}
        descriptor={descriptor}
        providerName={providerName}
      />
    </div>
  );
}

/** The one PUT that may be open: what it is saving, and when it has answered either way. */
interface ActiveSave {
  readonly form: UpdateProviderRuntimeSettingsBody;
  readonly settled: Promise<void>;
}

interface ProviderSettingsEditorProps {
  provider: string;
  descriptor: NonNullable<ReturnType<typeof useProviderSettings>['descriptor']>;
  providerName: string;
}

function ProviderSettingsEditor({
  provider,
  descriptor,
  providerName,
}: ProviderSettingsEditorProps) {
  const { t } = useI18n(settingsMessages);
  const { toast } = useToast();
  const { mutateAsync, isPending } = useUpdateProviderSettings(provider);
  const s = t.settings.providers;
  const initialForm = formFromDescriptor(descriptor.settings);
  const [form, setForm] = useState<UpdateProviderRuntimeSettingsBody>(initialForm);
  const [committedForm, setCommittedForm] =
    useState<UpdateProviderRuntimeSettingsBody>(initialForm);
  const activeSaveRef = useRef<ActiveSave | null>(null);
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dirty = !areProviderSettingsEqual(form, committedForm);

  // Both states are seeded once at mount, so a descriptor refreshed by another
  // tab's write would never reach these controls — the section would keep
  // showing the value it loaded with. Adopt the remote value of every field the
  // user has not edited: one still matching the descriptor this editor was last
  // showing has no local edit to lose.
  const shownFormRef = useRef(initialForm);

  useEffect(() => {
    const nextForm = formFromDescriptor(descriptor.settings);
    const shownForm = shownFormRef.current;
    if (areProviderSettingsEqual(shownForm, nextForm)) return;
    shownFormRef.current = nextForm;

    const sentForm = activeSaveRef.current?.form;
    setForm((currentForm) => rebaseDraft(shownForm, currentForm, nextForm, sentForm));
    // Always the newest known server state, so a dirty form stays dirty against
    // it and a failed save rolls back to what the server actually holds.
    setCommittedForm(nextForm);
  }, [descriptor.settings]);

  const persistForm = useCallback(
    (
      requestedForm: UpdateProviderRuntimeSettingsBody,
      /** A save that was open while this form was edited. */
      overtakenForm?: UpdateProviderRuntimeSettingsBody
    ): void => {
      const save = async () => {
        try {
          // Only the edited fields: the hub merges them, so a field another tab changed since
          // stays as that tab saved it.
          const nextDescriptor = await mutateAsync(
            changedFields(committedForm, requestedForm, overtakenForm)
          );
          const nextCommittedForm = formFromDescriptor(nextDescriptor.settings);
          setCommittedForm(nextCommittedForm);
          setForm((currentForm) => rebaseDraft(requestedForm, currentForm, nextCommittedForm));
        } catch (err) {
          setForm((currentForm) =>
            areProviderSettingsEqual(currentForm, requestedForm) ? committedForm : currentForm
          );
          toast(resolveApiErrorMessage(err, s.saveError), 'error');
        } finally {
          activeSaveRef.current = null;
        }
      };
      activeSaveRef.current = { form: requestedForm, settled: save() };
    },
    [committedForm, mutateAsync, s.saveError, toast]
  );

  useEffect(() => {
    if (!dirty || isPending) return;

    saveTimerRef.current = setTimeout(() => persistForm(form), PROVIDER_SETTINGS_AUTOSAVE_MS);

    return () => {
      if (saveTimerRef.current) {
        clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
    };
  }, [dirty, form, isPending, persistForm]);

  // The leave flush reads its inputs from a ref so it can stay subscribed to
  // nothing. Depending on them would run the cleanup on every render and save
  // each edit at once, before the debounced save of the same edit.
  const flushInputsRef = useRef({ dirty, form, persistForm });
  flushInputsRef.current = { dirty, form, persistForm };

  /** A field that commits while the page is left has no later render to show it. */
  const changeForm = (next: UpdateProviderRuntimeSettingsBody) => {
    flushInputsRef.current = {
      ...flushInputsRef.current,
      form: next,
      dirty: !areProviderSettingsEqual(next, committedForm),
    };
    setForm(next);
  };

  useSendOnLeave(() => {
    const flush = flushInputsRef.current;
    const activeSave = activeSaveRef.current;
    if (!activeSave) {
      if (flush.dirty) flush.persistForm(flush.form);
      return;
    }
    if (areProviderSettingsEqual(activeSave.form, flush.form)) return;
    // An edit made during a save follows it, so the older form cannot land last.
    void activeSave.settled.then(() => flush.persistForm(flush.form, activeSave.form));
  });

  return (
    <div className="space-y-6">
      <BackToProviders label={s.backToMenu} />
      <SettingsPage
        title={providerName}
        description={formatMessage(s.detailDescription, { provider: providerName })}
        actions={
          isPending ? (
            <div
              className="inline-flex items-center gap-1.5 text-xs text-fg-muted"
              // eslint-disable-next-line jsx-a11y/prefer-tag-over-role -- The status live region announces changes without implying a calculation output.
              role="status"
              aria-live="polite"
            >
              <Spinner size="sm" />
              {s.saving}
            </div>
          ) : null
        }
      >
        <ReasoningSettingsSection
          policy={descriptor.reasoning}
          effortSupported={descriptor.reasoningEffortSupported}
          form={form}
          onChange={changeForm}
        />
        <ToolSettingsSection
          maxOutputTokensLimit={descriptor.maxOutputTokensLimit}
          toolUseSupported={descriptor.toolUseSupported}
          parallelToolCallsSupported={descriptor.parallelToolCallsSupported}
          form={form}
          onChange={changeForm}
        />
        <CacheSettingsSection
          preferences={descriptor.promptCachePreferences}
          alwaysOnForSomeModels={descriptor.promptCacheAlwaysOnForSomeModels}
          compactionSupported={descriptor.providerCompactionSupported}
          form={form}
          onChange={changeForm}
        />
      </SettingsPage>
    </div>
  );
}
