import { createLazyFileRoute } from '@tanstack/react-router';

import { HomePage } from '@/features/home/HomePage';
import { useUserFirstName } from '@/hooks/use-user-first-name';
import { useApp } from '@/lib/app-context';

export const Route = createLazyFileRoute('/_authenticated/home')({
  component: HomeRoute,
});

function HomeRoute() {
  const app = useApp();
  const userName = useUserFirstName();

  return (
    <HomePage
      userName={userName}
      recentWorkdirs={app.settings.workspaceSettings.recentWorkdirs}
      onSelectChat={app.handleSelectChat}
      onNewChat={() => void app.handleNewChat()}
      onNewChatInWorkdir={(workdir, environmentId) =>
        void app.handleNewChatInWorkdir(workdir, environmentId)
      }
    />
  );
}
