import type { CoreMessages } from '@mangostudio/shared/i18n';
import type { ContinuationReasonCode, ProviderType } from '@mangostudio/shared/types';

import { useI18n } from '@/hooks/use-i18n';
import { formatMessage } from '@/lib/i18n-format';

import { EventRule } from './EventRule';

interface ContinuationEventMarkerProps {
  provider: ProviderType;
  modelName: string;
  fromProvider?: ProviderType;
  fromMode: string;
  toMode: string;
  reasonCode: ContinuationReasonCode;
  recovered: boolean;
}

function resolveTitleTemplate(reasonCode: ContinuationReasonCode, t: CoreMessages): string {
  const titles = t.chat.continuation.title;
  switch (reasonCode) {
    case 'provider_changed':
      return titles.providerChanged;
    case 'model_changed':
      return titles.modelChanged;
    case 'system_prompt_changed':
      return titles.systemPromptChanged;
    case 'toolset_changed':
      return titles.toolsetChanged;
    case 'agent_changed':
      return titles.agentChanged;
    case 'agent_runtime_changed':
      return titles.agentRuntimeChanged;
    case 'cursor_expired':
      return titles.cursorExpired;
    case 'cursor_invalid':
      return titles.cursorInvalid;
    case 'tool_result_cursor_loss':
      return titles.toolResultCursorLoss;
    case 'envelope_malformed':
      return titles.envelopeMalformed;
  }
}

const isError = (reasonCode: ContinuationReasonCode): boolean =>
  reasonCode === 'tool_result_cursor_loss';

export function ContinuationEventMarker({
  provider,
  modelName,
  fromProvider,
  fromMode,
  toMode,
  reasonCode,
  recovered,
}: ContinuationEventMarkerProps) {
  const { t } = useI18n();
  const template = resolveTitleTemplate(reasonCode, t);
  const label = formatMessage(template, {
    provider,
    model: modelName,
    fromProvider: fromProvider ?? provider,
    fromMode,
    toMode,
  });
  const suffix = recovered ? t.chat.continuation.recovered : t.chat.continuation.notRecovered;

  return (
    <EventRule tone={isError(reasonCode) ? 'danger' : 'neutral'}>
      {label} {suffix}
    </EventRule>
  );
}
