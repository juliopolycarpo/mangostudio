import type { EnvironmentUsage } from '@mangostudio/shared/environments';
import { Link } from '@tanstack/react-router';

import { Callout } from '@/components/ui/Callout';
import { chatTitleLabel } from '@/features/chat/lib/chat-title';
import { environmentsMessages } from '@/features/environments/environments-i18n';
import { useI18n } from '@/hooks/use-i18n';
import { useApp } from '@/lib/app-context';
import { formatMessage } from '@/lib/i18n-format';

/** Whether something keeps the environment from being removed. Unknown counts as unused: the hub decides. */
export function isEnvironmentUsed(usage: EnvironmentUsage | undefined): usage is EnvironmentUsage {
  return usage !== undefined && usage.chats.total + usage.mcpServers.total > 0;
}

/** Names the chats and MCP servers that use an environment, and what frees it from each. */
export function EnvironmentUsageNote({ usage }: { readonly usage: EnvironmentUsage }) {
  const { t } = useI18n(environmentsMessages);
  const labels = t.environments.entities.usage;
  const { chats, mcpServers } = usage;

  return (
    <Callout tone="warning" title={labels.title} className="text-left" role="alert">
      <div className="space-y-3">
        {chats.total > 0 ? (
          <div className="space-y-1">
            <p className="font-medium text-fg">
              {formatMessage(labels.chats, { count: String(chats.total) })}
            </p>
            <ChatLinks chats={chats} />
            {chats.total > chats.withoutMessages ? <p>{labels.startedChats}</p> : null}
            {chats.withoutMessages > 0 ? <p>{labels.emptyChats}</p> : null}
          </div>
        ) : null}
        {mcpServers.total > 0 ? (
          <div className="space-y-1">
            <p className="font-medium text-fg">
              {formatMessage(labels.servers, { count: String(mcpServers.total) })}
            </p>
            <ul className="list-none">
              {mcpServers.named.map((server) => (
                <li key={server.id} className="break-words">
                  {server.name}
                </li>
              ))}
              <MoreItem total={mcpServers.total} named={mcpServers.named.length} />
            </ul>
            <p>{labels.serversHint}</p>
            <Link to="/settings/mcp" className="text-accent-fg underline underline-offset-2">
              {labels.openServers}
            </Link>
          </div>
        ) : null}
      </div>
    </Callout>
  );
}

function ChatLinks({ chats }: { readonly chats: EnvironmentUsage['chats'] }) {
  const { t } = useI18n(environmentsMessages);
  const { handleSelectChat } = useApp();
  return (
    <ul className="list-none">
      {chats.named.map((chat) => (
        <li key={chat.id}>
          <button
            type="button"
            onClick={() => handleSelectChat(chat.id)}
            className="max-w-full cursor-pointer text-left break-words text-accent-fg underline underline-offset-2"
          >
            {chatTitleLabel(chat.title, t.chat.untitled)}
          </button>
          {chat.hasMessages ? null : ` · ${t.environments.entities.usage.chatWithoutMessages}`}
        </li>
      ))}
      <MoreItem total={chats.total} named={chats.named.length} />
    </ul>
  );
}

function MoreItem({ total, named }: { readonly total: number; readonly named: number }) {
  const { t } = useI18n(environmentsMessages);
  if (total <= named) return null;
  return (
    <li>{formatMessage(t.environments.entities.usage.more, { count: String(total - named) })}</li>
  );
}
