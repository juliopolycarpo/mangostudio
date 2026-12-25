import type { GitSettings } from '@mangostudio/shared/app-settings';
import {
  COMMIT_MESSAGE_MAX_DIFF_KB_MAX,
  COMMIT_MESSAGE_MAX_DIFF_KB_MIN,
  DEFAULT_COMMIT_MESSAGE_PROMPT,
} from '@mangostudio/shared/git';
import { RotateCcw } from 'lucide-react';

import { CommitNumberInput } from '@/components/settings/CommitNumberInput';
import { SettingsPage } from '@/components/settings/SettingsPage';
import { SettingsRow } from '@/components/settings/SettingsRow';
import { SettingsSection } from '@/components/settings/SettingsSection';
import { SettingToggle } from '@/components/settings/SettingToggle';
import { UnsavedTextNote } from '@/components/settings/UnsavedTextNote';
import { Button } from '@/components/ui/Button';
import { Callout } from '@/components/ui/Callout';
import { Select } from '@/components/ui/Select';
import { Textarea } from '@/components/ui/Textarea';
import { settingsMessages } from '@/features/settings/settings-i18n';
import { useI18n } from '@/hooks/use-i18n';
import { useModelCatalog } from '@/hooks/use-model-catalog';
import { useSavedTextDraft } from '@/hooks/use-saved-text-draft';
import { ICON_SM } from '@/lib/icon-sizes';
import { modelSelectOptions } from '@/lib/model-select-options';

interface GitSettingsPageProps {
  readonly settings: GitSettings;
  readonly setSignCommits: (value: boolean) => void;
  readonly setSignOff: (value: boolean) => void;
  readonly setPreferredCommitMessageModel: (value: string) => void;
  /** Rejects when the prompt was not stored, so the field can keep it. */
  readonly saveCommitMessageSystemPrompt: (value: string) => unknown;
  readonly resetCommitMessageSystemPrompt: () => void;
  readonly setCommitMessageMaxDiffKb: (value: number) => void;
}

export function GitSettingsPage({
  settings,
  setSignCommits,
  setSignOff,
  setPreferredCommitMessageModel,
  saveCommitMessageSystemPrompt,
  resetCommitMessageSystemPrompt,
  setCommitMessageMaxDiffKb,
}: GitSettingsPageProps) {
  const { t } = useI18n(settingsMessages);
  const labels = t.settings.git;
  const commitMessageLabels = labels.commitMessages;
  const { catalog } = useModelCatalog();
  // A blank prompt is not a prompt: what is stored for it is the default.
  const systemPrompt = useSavedTextDraft(settings.commitMessage.systemPrompt, (text) =>
    saveCommitMessageSystemPrompt(text.trim() ? text : DEFAULT_COMMIT_MESSAGE_PROMPT)
  );

  return (
    <SettingsPage title={labels.title} description={labels.description}>
      <SettingsSection>
        <SettingToggle
          label={labels.signCommitsLabel}
          description={labels.signCommitsDescription}
          checked={settings.signCommits}
          onChange={setSignCommits}
        />
        <SettingToggle
          label={labels.signOffLabel}
          description={labels.signOffDescription}
          checked={settings.signOff}
          onChange={setSignOff}
        />
      </SettingsSection>

      <SettingsSection
        title={commitMessageLabels.title}
        description={commitMessageLabels.description}
        notice={<Callout tone="info">{commitMessageLabels.dataNotice}</Callout>}
      >
        <SettingsRow
          label={commitMessageLabels.modelLabel}
          hint={commitMessageLabels.modelDescription}
          layout="field"
        >
          <Select
            value={settings.commitMessage.preferredModel}
            onChange={setPreferredCommitMessageModel}
            ariaLabel={commitMessageLabels.modelLabel}
            options={modelSelectOptions(
              { value: '', label: commitMessageLabels.modelCurrent },
              settings.commitMessage.preferredModel,
              catalog.textModels
            )}
          />
        </SettingsRow>

        <SettingsRow
          label={commitMessageLabels.promptLabel}
          hint={commitMessageLabels.promptDescription}
          htmlFor="commit-message-prompt"
          layout="stacked"
          aside={
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => {
                systemPrompt.drop();
                resetCommitMessageSystemPrompt();
              }}
            >
              <RotateCcw size={ICON_SM} />
              {commitMessageLabels.resetPrompt}
            </Button>
          }
        >
          <Textarea id="commit-message-prompt" {...systemPrompt.props} rows={8} />
          <UnsavedTextNote shown={systemPrompt.failed} />
        </SettingsRow>

        <SettingsRow
          label={commitMessageLabels.maxDiffLabel}
          hint={commitMessageLabels.maxDiffDescription}
          htmlFor="commit-message-max-diff"
        >
          <CommitNumberInput
            id="commit-message-max-diff"
            min={COMMIT_MESSAGE_MAX_DIFF_KB_MIN}
            max={COMMIT_MESSAGE_MAX_DIFF_KB_MAX}
            clamp
            normalize={Math.trunc}
            value={settings.commitMessage.maxDiffKb}
            onCommit={setCommitMessageMaxDiffKb}
          />
        </SettingsRow>
      </SettingsSection>
    </SettingsPage>
  );
}
