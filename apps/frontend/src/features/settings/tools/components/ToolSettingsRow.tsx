/**
 * One tool as a settings row: its name and what it lets the agent do, the
 * switch that turns it on, and the parameters it exposes underneath.
 */

import type {
  ToolSettingsDescriptor,
  ToolSettingsListResponse,
  UpdateToolSettingsBody,
} from '@mangostudio/shared/tool-settings';
import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { SettingsRow } from '@/components/settings/SettingsRow';
import { useToast } from '@/components/ui/Toast';
import { ToggleSwitch } from '@/components/ui/Toggle';
import { settingsMessages } from '@/features/settings/settings-i18n';
import { useI18n } from '@/hooks/use-i18n';
import { useSendOnLeave } from '@/lib/page-leave';
import { changedFields, rebaseDraft } from '@/lib/rebase-draft';
import { resolveApiErrorMessage } from '@/lib/utils';

import { useUpdateToolSetting } from '../hooks/use-tool-settings';
import { toolText } from '../lib/tool-text';
import { toolSettingsKeys } from '../queries';
import { ToolParameterField } from './ToolParameterField';

const TOOL_PARAMETERS_AUTOSAVE_MS = 300;

function areToolParametersEqual(
  left: Record<string, unknown>,
  right: Record<string, unknown>
): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

interface ToolSettingsRowProps {
  descriptor: ToolSettingsDescriptor;
}

export function ToolSettingsRow({ descriptor }: ToolSettingsRowProps) {
  const { t } = useI18n(settingsMessages);
  const s = t.settings.tools;
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const { mutateAsync, isPending: isMutationPending } = useUpdateToolSetting();
  const text = toolText(descriptor, s);
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isMountedRef = useRef(true);
  const activeParameterSaveRef = useRef<Record<string, unknown> | null>(null);

  const [isParameterSavePending, setParameterSavePending] = useState(false);
  const isPending = isMutationPending || isParameterSavePending;
  const [enabled, setEnabled] = useState(descriptor.enabled);
  const [parameterState, setParameterState] = useState(() => ({
    value: descriptor.parameters,
    saved: descriptor.parameters,
  }));
  const params = parameterState.value;

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  // Now that a write from another tab refetches this list, the descriptor can
  // change under a mounted card while `enabled`/`params` — local state — stay
  // put. Left alone, the next `hasUnsavedParams` comparison reads the remote
  // value as a local edit and autosaves the stale params straight back over it,
  // which the other tab then sees as *its* remote change: two tabs on this page
  // would trade writes forever. Adopt a remote change only where the user has
  // not edited. An explicit return to the saved value while a request is
  // pending is still a local edit, even when the two objects have equal values.
  const shownDescriptorRef = useRef(descriptor);

  useEffect(() => {
    const shownDescriptor = shownDescriptorRef.current;
    if (shownDescriptor === descriptor) return;
    shownDescriptorRef.current = descriptor;

    if (shownDescriptor.enabled !== descriptor.enabled) {
      setEnabled((currentEnabled) =>
        currentEnabled === shownDescriptor.enabled ? descriptor.enabled : currentEnabled
      );
    }

    const request = activeParameterSaveRef.current;
    const saved = descriptor.parameters;
    setParameterState((current) => {
      if (areToolParametersEqual(current.saved, saved)) return current;
      const hasNewerEdit = request !== null && current.value !== request;
      const adopt =
        current.value === current.saved ||
        (!hasNewerEdit && areToolParametersEqual(current.value, saved));
      // The edited parameters stay; the others take what another tab saved.
      const edited = rebaseDraft(current.saved, current.value, saved, request ?? undefined);
      return { value: adopt ? saved : edited, saved };
    });
  }, [descriptor]);

  // Every write this row has open, for the unmount flush to wait on: the hub
  // merges each one into the stored row, so two at once can undo each other.
  const openWritesRef = useRef(new Set<Promise<unknown>>());
  const writeSetting = useCallback(
    (body: UpdateToolSettingsBody) => {
      const write = mutateAsync({ toolName: descriptor.name, body });
      const forget = () => openWritesRef.current.delete(write);
      openWritesRef.current.add(write);
      write.then(forget, forget);
      return write;
    },
    [mutateAsync, descriptor.name]
  );

  const handleToggle = useCallback(async () => {
    const newEnabled = !enabled;
    setEnabled(newEnabled);
    try {
      const nextDescriptor = await writeSetting({ enabled: newEnabled });
      if (!isMountedRef.current) return;
      setEnabled(typeof nextDescriptor.enabled === 'boolean' ? nextDescriptor.enabled : newEnabled);
    } catch (error) {
      if (!isMountedRef.current) return;
      setEnabled(descriptor.enabled);
      toast(resolveApiErrorMessage(error, s.saveError), 'error');
    }
  }, [enabled, writeSetting, descriptor.enabled, toast, s.saveError]);

  // Read by the leave flush, which may run before the next render.
  const flushInputsRef = useRef({
    canSave: false,
    params,
    saved: parameterState.saved,
    persistParameters: (_overtaken?: Record<string, unknown>, _params?: typeof params) =>
      Promise.resolve(),
  });

  const handleParamChange = useCallback((name: string, value: unknown) => {
    const latestInputs = flushInputsRef.current;
    flushInputsRef.current = { ...latestInputs, params: { ...latestInputs.params, [name]: value } };
    const saving = activeParameterSaveRef.current !== null;
    setParameterState((current) => {
      const next = { ...current.value, [name]: value };
      return {
        ...current,
        value: !saving && areToolParametersEqual(next, current.saved) ? current.saved : next,
      };
    });
  }, []);

  const persistParameters = useCallback(
    async (overtaken?: Record<string, unknown>, requestedParams = params) => {
      if (activeParameterSaveRef.current !== null) return;
      // Only the edited parameters: the hub merges them, so a parameter another tab changed
      // since stays as that tab saved it. `overtaken` is a save that was open during the edit.
      const parameters = changedFields(parameterState.saved, requestedParams, overtaken);
      activeParameterSaveRef.current = requestedParams;
      if (isMountedRef.current) setParameterSavePending(true);

      try {
        const nextDescriptor = await writeSetting({ parameters });
        if (!isMountedRef.current) return;
        // The mutation updates the list before awaiting capability invalidation.
        // A later list update may have superseded its response in that interval.
        const saved =
          queryClient
            .getQueryData<ToolSettingsListResponse>(toolSettingsKeys.list())
            ?.tools.find((tool) => tool.name === descriptor.name)?.parameters ??
          nextDescriptor.parameters ??
          requestedParams;
        setParameterState((current) => ({
          value:
            current.value === requestedParams || areToolParametersEqual(current.value, saved)
              ? saved
              : rebaseDraft(requestedParams, current.value, saved),
          saved,
        }));
      } catch (error) {
        if (!isMountedRef.current) return;
        toast(resolveApiErrorMessage(error, s.saveError), 'error');
        setParameterState((current) =>
          current.value === requestedParams || areToolParametersEqual(current.value, current.saved)
            ? { ...current, value: current.saved }
            : current
        );
      } finally {
        activeParameterSaveRef.current = null;
        if (isMountedRef.current) setParameterSavePending(false);
      }
    },
    [writeSetting, descriptor.name, parameterState.saved, params, queryClient, toast, s.saveError]
  );

  const hasParameters = descriptor.parameterDescriptors.length > 0;
  const hasUnsavedParams = useMemo(
    () => enabled && hasParameters && !areToolParametersEqual(params, parameterState.saved),
    [enabled, hasParameters, parameterState.saved, params]
  );

  useEffect(() => {
    if (!hasUnsavedParams || isPending) return;

    if (saveTimerRef.current) {
      clearTimeout(saveTimerRef.current);
    }

    saveTimerRef.current = setTimeout(() => {
      void persistParameters();
    }, TOOL_PARAMETERS_AUTOSAVE_MS);

    return () => {
      if (saveTimerRef.current) {
        clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
    };
  }, [hasUnsavedParams, isPending, persistParameters]);

  // Hold the latest flush inputs in a ref so the leave flush can stay subscribed
  // to nothing. An effect that depended on persistParameters/params would re-run
  // its cleanup on every keystroke and fire an immediate, non-debounced save of
  // the previous value, defeating the autosave debounce.
  flushInputsRef.current = {
    canSave: enabled && hasParameters,
    params,
    saved: parameterState.saved,
    persistParameters,
  };

  useSendOnLeave(() => {
    if (saveTimerRef.current) {
      clearTimeout(saveTimerRef.current);
    }
    const latest = flushInputsRef.current;
    // What the hub will hold once an open save lands, not what it held before.
    const openSave = activeParameterSaveRef.current ?? undefined;
    const stored = openSave ?? latest.saved;
    if (!latest.canSave || areToolParametersEqual(latest.params, stored)) return;
    const send = () => void latest.persistParameters(openSave, latest.params);
    // At once when nothing is open: a page being unloaded runs nothing later.
    if (openWritesRef.current.size === 0) send();
    else void Promise.allSettled(openWritesRef.current).then(send);
  });

  return (
    <div>
      <SettingsRow
        as={descriptor.canDisable ? 'label' : 'div'}
        label={<span className="font-semibold">{text.title}</span>}
        hint={text.description}
      >
        {descriptor.canDisable ? (
          <ToggleSwitch
            checked={enabled}
            onChange={() => void handleToggle()}
            aria-label={text.title}
          />
        ) : (
          <span className="block text-right text-xs text-fg-muted">{s.cannotDisable}</span>
        )}
      </SettingsRow>

      {hasParameters && (
        // The rail says these belong to the tool above, and their names are a
        // step smaller than the tool's own.
        <div className="mx-4 mb-4 space-y-4 border-l border-stroke pl-4">
          {descriptor.parameterDescriptors.map((pd) => {
            const qualityDisabled =
              pd.name === 'defaultQuality' && params.letAiDecideQuality === true;
            return (
              <ToolParameterField
                key={pd.name}
                toolName={descriptor.name}
                descriptor={pd}
                value={params[pd.name]}
                onChange={(v) => handleParamChange(pd.name, v)}
                disabled={!enabled || qualityDisabled}
              />
            );
          })}
          {isPending && (
            <p
              className="text-xs text-fg-muted"
              // eslint-disable-next-line jsx-a11y/prefer-tag-over-role -- The status live region announces changes without implying a calculation output.
              role="status"
              aria-live="polite"
            >
              {s.saving}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
