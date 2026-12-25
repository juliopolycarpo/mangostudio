import { useQuery } from '@tanstack/react-query';
import { createLazyFileRoute } from '@tanstack/react-router';

import { PromptSettings } from '@/components/settings/PromptSettings';
import { agentSettingsListQueryOptions } from '@/features/settings/agents/queries';
import { useApp } from '@/lib/app-context';

export const Route = createLazyFileRoute('/_authenticated/settings/prompts')({
  component: PromptSettingsRoute,
});

function PromptSettingsRoute() {
  const app = useApp();
  const { data } = useQuery(agentSettingsListQueryOptions());
  const defaultAgent = data?.agents.find((agent) => agent.id === 'default');

  return (
    <PromptSettings
      promptSettings={app.settings.promptSettings}
      defaultAgentHasOwnPrompt={Boolean(defaultAgent?.systemPrompt.trim())}
      onTextSystemPromptSave={app.settings.saveTextSystemPrompt}
      onImageSystemPromptSave={app.settings.saveImageSystemPrompt}
      onRuleFilePathSave={app.settings.saveRuleFilePath}
      onUpdateRuleFile={app.settings.updateRuleFileSetting}
      onAddCustomRule={app.settings.addCustomRule}
      onRemoveCustomRule={app.settings.removeCustomRule}
    />
  );
}
