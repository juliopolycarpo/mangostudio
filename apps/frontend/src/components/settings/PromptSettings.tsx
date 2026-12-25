import type {
  PromptSettings as PromptSettingsData,
  RuleFileSetting,
} from '@mangostudio/shared/prompt-rules';
import { Link } from '@tanstack/react-router';
import { FileText, Plus } from 'lucide-react';
import { useCallback } from 'react';

import { RuleFileRows } from '@/components/settings/RuleFileRows';
import { SettingsPage } from '@/components/settings/SettingsPage';
import { SettingsRow } from '@/components/settings/SettingsRow';
import { SettingsSection } from '@/components/settings/SettingsSection';
import { Button, buttonClassName } from '@/components/ui/Button';
import { Callout } from '@/components/ui/Callout';
import { EmptyState } from '@/components/ui/EmptyState';
import { Textarea } from '@/components/ui/Textarea';
import { settingsMessages } from '@/features/settings/settings-i18n';
import { useI18n } from '@/hooks/use-i18n';
import { ICON_LG, ICON_SM } from '@/lib/icon-sizes';

interface PromptSettingsProps {
  promptSettings: PromptSettingsData;
  /** The Default agent's own prompt replaces the text system prompt, so the page says so. */
  defaultAgentHasOwnPrompt?: boolean;
  onTextSystemPromptChange: (value: string) => void;
  onImageSystemPromptChange: (value: string) => void;
  onUpdateRuleFile: (id: string, updates: Partial<RuleFileSetting>) => void;
  onAddCustomRule: () => void;
  onRemoveCustomRule: (id: string) => void;
}

export function PromptSettings({
  promptSettings,
  defaultAgentHasOwnPrompt = false,
  onTextSystemPromptChange,
  onImageSystemPromptChange,
  onUpdateRuleFile,
  onAddCustomRule,
  onRemoveCustomRule,
}: PromptSettingsProps) {
  const { t } = useI18n(settingsMessages);
  const s = t.settings.prompts;

  const handleUpdateAgentsMd = useCallback(
    (updates: Partial<RuleFileSetting>) => onUpdateRuleFile('agentsMd', updates),
    [onUpdateRuleFile]
  );

  const handleUpdateClaudeMd = useCallback(
    (updates: Partial<RuleFileSetting>) => onUpdateRuleFile('claudeMd', updates),
    [onUpdateRuleFile]
  );

  const ruleLabels = {
    enabledLabel: s.enabledLabel,
    injectionRoleLabel: s.injectionRoleLabel,
    injectionRoleSystem: s.injectionRoleSystem,
    injectionRoleUser: s.injectionRoleUser,
    frequencyLabel: s.frequencyLabel,
    frequencyFirstTurn: s.frequencyFirstTurn,
    frequencyHint: s.frequencyHint,
    frequencyEveryTurn: s.frequencyEveryTurn,
    removeRule: s.removeRule,
    rulePathLabel: s.rulePathLabel,
    rulePathPlaceholder: s.rulePathPlaceholder,
  };
  const hasCustomRules = promptSettings.customRules.length > 0;
  const addRuleButton = (
    <Button variant="secondary" size="sm" onClick={onAddCustomRule}>
      <Plus size={ICON_SM} />
      {s.addRule}
    </Button>
  );

  return (
    <SettingsPage title={t.settings.tabs.prompts} description={s.description}>
      <SettingsSection title={s.defaultPromptsLabel}>
        <SettingsRow
          label={s.textSystemPromptLabel}
          hint={s.textSystemPromptHint}
          htmlFor="text-system-prompt"
          layout="stacked"
        >
          <Textarea
            id="text-system-prompt"
            value={promptSettings.textSystemPrompt}
            onChange={(e) => onTextSystemPromptChange(e.target.value)}
            placeholder={s.textSystemPromptPlaceholder}
            rows={4}
          />
          {defaultAgentHasOwnPrompt ? (
            <Callout
              tone="info"
              className="mt-3"
              title={s.defaultAgentOwnPromptTitle}
              action={
                <Link to="/settings/agents" className={buttonClassName('secondary', 'sm')}>
                  {s.openAgents}
                </Link>
              }
            >
              {s.defaultAgentOwnPromptHint}
            </Callout>
          ) : null}
        </SettingsRow>
        <SettingsRow
          label={s.imageSystemPromptLabel}
          hint={s.imageSystemPromptHint}
          htmlFor="image-system-prompt"
          layout="stacked"
        >
          <Textarea
            id="image-system-prompt"
            value={promptSettings.imageSystemPrompt}
            onChange={(e) => onImageSystemPromptChange(e.target.value)}
            placeholder={s.imageSystemPromptPlaceholder}
            rows={4}
          />
        </SettingsRow>
      </SettingsSection>

      <SettingsSection title={s.ruleFilesLabel} cards>
        <RuleFileRows
          setting={promptSettings.agentsMd}
          isFixed
          onUpdate={handleUpdateAgentsMd}
          labels={ruleLabels}
        />
        <RuleFileRows
          setting={promptSettings.claudeMd}
          isFixed
          onUpdate={handleUpdateClaudeMd}
          labels={ruleLabels}
        />
      </SettingsSection>

      <SettingsSection
        title={s.customRulesLabel}
        description={s.customRulesDescription}
        cards
        // The empty state carries its own Add, so the header's is not drawn beside it.
        action={hasCustomRules ? addRuleButton : undefined}
      >
        {promptSettings.customRules.map((rule) => (
          <RuleFileRows
            key={rule.id}
            setting={rule}
            onUpdate={(updates) => onUpdateRuleFile(rule.id, updates)}
            onRemove={() => onRemoveCustomRule(rule.id)}
            labels={ruleLabels}
          />
        ))}

        {hasCustomRules ? null : (
          <EmptyState
            icon={<FileText size={ICON_LG} />}
            title={s.customRulesEmpty}
            hint={s.customRulesEmptyHint}
            action={addRuleButton}
          />
        )}
      </SettingsSection>
    </SettingsPage>
  );
}
