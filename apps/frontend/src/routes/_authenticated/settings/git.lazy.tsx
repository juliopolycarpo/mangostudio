import { createLazyFileRoute } from '@tanstack/react-router';

import { GitSettingsPage } from '@/features/settings/git';
import { useApp } from '@/lib/app-context';

export const Route = createLazyFileRoute('/_authenticated/settings/git')({
  component: GitSettingsRoute,
});

function GitSettingsRoute() {
  const app = useApp();

  return (
    <GitSettingsPage
      settings={app.settings.gitSettings}
      setSignCommits={app.settings.setSignCommits}
      setSignOff={app.settings.setSignOff}
      setPreferredCommitMessageModel={app.settings.setPreferredCommitMessageModel}
      saveCommitMessageSystemPrompt={app.settings.saveCommitMessageSystemPrompt}
      resetCommitMessageSystemPrompt={app.settings.resetCommitMessageSystemPrompt}
      setCommitMessageMaxDiffKb={app.settings.setCommitMessageMaxDiffKb}
    />
  );
}
