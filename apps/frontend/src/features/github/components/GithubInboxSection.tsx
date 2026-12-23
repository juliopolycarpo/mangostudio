import { Inbox } from 'lucide-react';

import { githubMessages } from '@/features/github/github-i18n';
import { useI18n } from '@/hooks/use-i18n';
import { formatMessage } from '@/lib/i18n-format';
import { ICON_LG } from '@/lib/icon-sizes';

import type { GithubInbox } from '../hooks/use-github-inbox';
import { GithubListGate } from './GithubListGate';
import { GithubPrBadge } from './GithubPrBadge';
import { GithubRowMenu } from './GithubRowMenu';
import { GithubRowShell } from './GithubRowShell';
import { GithubSection } from './GithubSection';
import { GithubRefreshButton, GithubStaleness } from './GithubStaleness';

interface GithubInboxSectionProps {
  readonly chatId: string;
  /** The panel's read of the queue; the panel owns it to tell a signed-out `gh` from an empty queue. */
  readonly inbox: GithubInbox;
  readonly collapsed: boolean;
  readonly onToggle: () => void;
}

/** The rail's testid for the cross-repo review queue. */
const GITHUB_INBOX_TESTID = 'github-inbox-section';

/**
 * Pull requests waiting on this user's review, across every repository.
 *
 * Sits above the repository section because it is the one thing on the panel
 * that is about the user rather than about the folder they happen to have open:
 * a review request does not stop mattering because you switched projects.
 *
 * @example
 * <GithubInboxSection chatId={chatId} inbox={inbox} collapsed={false} onToggle={toggleInbox} />
 */
export function GithubInboxSection({
  chatId,
  inbox,
  collapsed,
  onToggle,
}: GithubInboxSectionProps) {
  const { t } = useI18n(githubMessages);
  const { query, refresh } = inbox;
  const data = query.data;

  return (
    <GithubSection
      label={t.github.panel.inbox}
      testId={GITHUB_INBOX_TESTID}
      collapsed={collapsed}
      onToggle={onToggle}
      action={
        <>
          <GithubStaleness
            cachedAt={data?.state === 'ok' ? data.cachedAt : null}
            refreshing={query.isFetching}
          />
          <GithubRefreshButton onRefresh={refresh} refreshing={query.isFetching} />
        </>
      }
    >
      <GithubListGate
        query={query}
        errorLabel={t.github.errors.inbox}
        emptyLabel={t.github.empty.inbox}
        emptyIcon={<Inbox size={ICON_LG} />}
      >
        {(payload) =>
          payload.items.map((item) => (
            <GithubRowShell key={item.url}>
              {/* An anchor, not a button: an inbox row is in another repository,
                  so there is no local detail view to open — the browser is the
                  destination and middle-click should behave like one. */}
              <a
                href={item.url}
                target="_blank"
                rel="noopener noreferrer"
                className="min-w-0 flex-1"
              >
                <span className="block truncate text-sm font-medium text-fg">{item.title}</span>
                <span className="mt-0.5 block truncate font-mono text-xs text-fg-muted">
                  {formatMessage(t.home.github.row, {
                    repo: item.repository.nameWithOwner,
                    number: String(item.number),
                  })}
                </span>
              </a>
              <GithubPrBadge state={item.state} draft={item.isDraft} />
              <GithubRowMenu
                chatId={chatId}
                target={{
                  url: item.url,
                  number: item.number,
                  nameWithOwner: item.repository.nameWithOwner,
                }}
              />
            </GithubRowShell>
          ))
        }
      </GithubListGate>
    </GithubSection>
  );
}
