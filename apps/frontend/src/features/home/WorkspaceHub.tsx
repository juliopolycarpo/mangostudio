/**
 * The new-conversation surface: a greeting, what the workspace looks like right
 * now, and a few ways to start.
 *
 * Every card degrades on its own — skeleton while loading, hidden on error or
 * on nothing-to-report — because none of them is a reason to stop the user from
 * typing. Composed here rather than in `ChatPage` so the `/home` dashboard
 * can mount the same widgets against a cross-workspace scope.
 */

import { LOCAL_ENVIRONMENT_ID } from '@mangostudio/shared/environments/values';
import type { ExternalAgentTargetId } from '@mangostudio/shared/external-agents';
import * as motion from 'motion/react-m';

import { ACTIVITY_STRIP_ROWS, ActivityCard } from '@/features/activity/ActivityCard';
import { useCardGrid } from '@/lib/motion/use-card-grid';

import { AgentsCard } from './widgets/AgentsCard';
import { EnvironmentHealthCard } from './widgets/EnvironmentHealthCard';
import { GreetingHeader } from './widgets/GreetingHeader';
import { LibraryDivergenceCard } from './widgets/LibraryDivergenceCard';
import { SuggestedActions } from './widgets/SuggestedActions';
import { UncommittedWorkCard } from './widgets/UncommittedWorkCard';
import { WorkspaceCard } from './widgets/WorkspaceCard';

export interface WorkspaceHubProps {
  chatId: string | null;
  userName: string;
  workdir: string | null;
  /** The chat's machine; `null` with no chat, which reads as Local (see the hub body). */
  environmentId: string | null;
  /** Set when this chat's runner is a vendor CLI, so its quota can be shown. */
  activeTargetId?: ExternalAgentTargetId;
  onChooseWorkdir?: () => void;
  /**
   * Opens another chat. Without it the uncommitted-work card does not render
   * at all: a list of sessions you cannot jump to is a list of regrets.
   */
  onSelectChat?: (chatId: string) => void;
  /** Fills the composer with a starter rather than sending it. */
  onUsePrompt: (prompt: string) => void;
}

export function WorkspaceHub({
  chatId,
  userName,
  workdir,
  environmentId,
  activeTargetId,
  onChooseWorkdir,
  onSelectChat,
  onUsePrompt,
}: WorkspaceHubProps) {
  const cardGrid = useCardGrid();
  // With no chat open `environmentId` is null, but the hub is not
  // environment-less: a new chat is always created on Local (the create body
  // has no machine field), so Local is the machine these cards describe. A null
  // here used to disable the agents query and leave its card claiming that no
  // CLI is installed.
  const hubEnvironmentId = environmentId ?? LOCAL_ENVIRONMENT_ID;
  return (
    // The hairline under the region is the scroll cue: the hub is taller than the
    // space above the composer, so its last row is cut mid-glyph, and without an
    // edge that cut reads as a rendering fault. With one, content ends at a
    // visible frame, the way any clipped list does. No fade (decision 1).
    // The margin under it matches the composer's own bottom inset, so the
    // composer's frame sits in the same air above as below instead of touching
    // the hairline; the chat route has no hairline and needs none.
    <div
      className="app-scrollbar mb-3 flex flex-1 scroll-pb-8 flex-col overflow-y-auto border-b border-stroke px-4 py-8 sm:mb-4 sm:px-6 md:mb-6"
      data-testid="workspace-hub"
    >
      {/* `my-auto` inside a flex column centres a short hub in the space above
          the composer and does nothing once the cards outgrow it — which
          `justify-center` would not: that clips the top of tall content. */}
      <div className="@container mx-auto my-auto flex w-full max-w-4xl flex-col gap-8">
        <GreetingHeader userName={userName} />

        {/* Drives the `SectionCard` each of these renders through, via motion's
            variant context — the cards need no prop and no index. Two columns
            by the hub's own width, not the window's: the sidebar and a side panel
            leave it as narrow as a phone in a window of 1100px. Below 38rem a half
            card cannot hold an agent's name beside its longest state. */}
        <motion.div {...cardGrid} className="grid grid-cols-1 gap-6 @min-[38rem]:grid-cols-2">
          {chatId ? (
            <WorkspaceCard chatId={chatId} workdir={workdir} onChooseWorkdir={onChooseWorkdir} />
          ) : null}
          <AgentsCard
            environmentId={hubEnvironmentId}
            activeTargetId={activeTargetId}
            // With no chat there is no workspace card beside it, and a
            // half-width card against dead space is the first thing a new
            // account sees.
            className={chatId ? undefined : '@min-[38rem]:col-span-2'}
          />
          <EnvironmentHealthCard activeEnvironmentId={hubEnvironmentId} />
          <LibraryDivergenceCard
            environmentId={hubEnvironmentId}
            kind="skill"
            className="@min-[38rem]:col-span-2"
          />
          {onSelectChat ? (
            <UncommittedWorkCard
              currentFolder={workdir ? { environmentId: hubEnvironmentId, workdir } : null}
              onSelectChat={onSelectChat}
            />
          ) : null}
          <ActivityCard limit={ACTIVITY_STRIP_ROWS} compact className="@min-[38rem]:col-span-2" />
        </motion.div>

        <SuggestedActions chatId={chatId} onSelect={onUsePrompt} />
      </div>
    </div>
  );
}
