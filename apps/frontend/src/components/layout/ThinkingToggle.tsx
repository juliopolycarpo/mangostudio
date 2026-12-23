import type { ReasoningEffort } from '@mangostudio/shared/types';
import { Brain } from 'lucide-react';

import { ChipSelect } from '@/components/ui/ChipSelect';
import { LockedChip } from '@/components/ui/LockedChip';
import type { ComposerThinking } from '@/features/chat/hooks/use-composer-thinking';
import { useI18n } from '@/hooks/use-i18n';
import { ICON_SM } from '@/lib/icon-sizes';

/**
 * The composer's thinking and effort chips. The efforts offered are the ones
 * the provider takes. A value the selected agent sets is stated as a fact, not
 * offered as a control: a click could not change what the turn uses.
 */
export function ThinkingToggle({
  enabled,
  effort,
  efforts,
  enabledSetByAgent,
  effortSetByAgent,
  onToggle,
  onEffortChange,
}: ComposerThinking) {
  const { t } = useI18n();

  const effortLabels: Record<ReasoningEffort, string> = {
    low: t.thinking.effortLow,
    medium: t.thinking.effortMedium,
    high: t.thinking.effortHigh,
    xhigh: t.thinking.effortXHigh,
    max: t.thinking.effortMax,
  };

  return (
    // Two chips on the composer's status line, returned as a fragment so both
    // are children of that strip and it draws its `·` between them and around
    // them the way it does between every other pair. Each sits in a slot: the
    // strip draws its dot inside the child, and a bare chip as the child put
    // the dot in its own padding and inside its pressed wash.
    <>
      {enabledSetByAgent ? (
        <LockedChip
          label={t.thinking.enable}
          value={enabled ? t.thinking.on : t.thinking.off}
          reason={t.thinking.setByAgent}
          icon={<Brain size={ICON_SM} className="shrink-0" />}
        />
      ) : (
        <span className="flex items-center">
          <button
            type="button"
            onClick={() => onToggle(!enabled)}
            aria-pressed={enabled}
            // The on state is styled off `aria-pressed` in `index.css`: a
            // `fill-selected` wash and the icon in the composer's runner colour.
            // The effort chip that appears beside it is the third cue.
            className="composer-chip"
          >
            <Brain size={ICON_SM} className="shrink-0" />
            {/* The strip's dialect: its keys are lowercase (`model:`, `effort:`). */}
            <span className="composer-chip-key">{t.thinking.enable}</span>
          </button>
        </span>
      )}

      {/* Effort selector — only visible when reasoning is on */}
      {enabled && effortSetByAgent ? (
        <LockedChip
          label={t.chat.input.effortLabel}
          value={effortLabels[effort]}
          reason={t.thinking.setByAgent}
        />
      ) : null}
      {enabled && !effortSetByAgent ? (
        <ChipSelect
          value={effort}
          options={efforts.map((candidate) => ({
            value: candidate,
            label: effortLabels[candidate],
          }))}
          onChange={(next) => onEffortChange(next as ReasoningEffort)}
          // `effort: medium`, the way the external runner's chip reads: both
          // runners state this setting as a key and a value, in the same key.
          label={t.chat.input.effortLabel}
          ariaLabel={t.thinking.effort}
          className="max-w-[11rem]"
          panelClassName="w-40"
        />
      ) : null}
    </>
  );
}
