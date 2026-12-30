/**
 * The parts of the composer's MCP menu that only matter once it is open: the
 * popover's catalog of every enabled server's prompts and resources, and the
 * argument form a prompt with arguments opens. `McpComposerMenu` owns the chip
 * and the state, and loads this module on the first hover, focus or press.
 */

import type {
  McpPromptDescriptor,
  McpResourceDescriptor,
  McpServer,
} from '@mangostudio/shared/mcp';
import { useQueries, useQuery } from '@tanstack/react-query';
import { FileText, SquareSlash } from 'lucide-react';
import { type ReactNode, useState } from 'react';

import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Callout } from '@/components/ui/Callout';
import { Dialog } from '@/components/ui/Dialog';
import { FIELD_CLASS } from '@/components/ui/Input';
import { Skeleton } from '@/components/ui/Skeleton';
import {
  mcpServerListQueryOptions,
  mcpServerPromptsQueryOptions,
  mcpServerResourcesQueryOptions,
} from '@/features/settings/mcp/queries';
import { useI18n } from '@/hooks/use-i18n';
import { ICON_MD } from '@/lib/icon-sizes';

import { missingRequiredMcpArguments } from '../lib/mcp-prompt-args';

/** What one enabled server offers the menu, with how far the asking has got. */
interface McpServerCatalog {
  readonly server: McpServer;
  readonly prompts: readonly McpPromptDescriptor[];
  readonly resources: readonly McpResourceDescriptor[];
  /** Either listing is still on its way. */
  readonly loading: boolean;
  /** Either listing failed for a reason other than "this server doesn't do that". */
  readonly failed: boolean;
}

export interface McpMenuCatalogProps {
  chatId: string | null;
  busy: boolean;
  onPromptClick: (serverId: string, prompt: McpPromptDescriptor) => void;
  onResourceClick: (serverId: string, uri: string) => void;
}

/**
 * The popover's body: every enabled server's prompts and resources, or the
 * reason there is nothing to show.
 *
 * The listings are asked for here rather than inside each server's section
 * because the panel has to know what its sections add up to. A tools-only
 * server (both capabilities unsupported — the most common kind) contributes
 * nothing, and when every server is like that the sections together drew an
 * empty bordered box with no word in it. Only mounted while the popover is
 * open, so nothing is fetched for a menu nobody opened.
 */
export function McpMenuCatalog({
  chatId,
  busy,
  onPromptClick,
  onResourceClick,
}: McpMenuCatalogProps) {
  const { t } = useI18n();
  const labels = t.chat.input;
  const serversQuery = useQuery(mcpServerListQueryOptions());
  const servers = (serversQuery.data?.servers ?? []).filter((server) => server.enabled);
  // One list for both kinds, a server's two next to each other: they are sent in this
  // order, and only reads that wait at the same time share one start of the server.
  const queries = useQueries({
    queries: servers.flatMap(({ id }) => [
      mcpServerPromptsQueryOptions(id),
      mcpServerResourcesQueryOptions(id),
    ]),
  });

  // A refetch that fails keeps the list it had, so only a menu with nothing to
  // show can be a failed one — and the list failing is not "no prompts".
  if (!serversQuery.data) {
    return serversQuery.isError ? (
      <McpLoadFailed
        retrying={serversQuery.isFetching}
        onRetry={() => void serversQuery.refetch()}
      />
    ) : (
      <McpMenuLoading />
    );
  }

  const catalogs: McpServerCatalog[] = servers.map((server, index) => {
    const [prompts, resources] = queries.slice(index * 2);
    return {
      server,
      prompts: prompts?.data && 'prompts' in prompts.data ? prompts.data.prompts : [],
      resources: resources?.data && 'resources' in resources.data ? resources.data.resources : [],
      loading: Boolean(prompts?.isPending || resources?.isPending),
      failed: Boolean(prompts?.isError || resources?.isError),
    };
  });
  const loading = catalogs.some((catalog) => catalog.loading);
  const failed = catalogs.some((catalog) => catalog.failed);
  const hasContent = catalogs.some(
    (catalog) => catalog.prompts.length > 0 || catalog.resources.length > 0
  );
  const failedQueries = queries.filter((query) => query.isError);
  const retry = () => {
    for (const query of failedQueries) void query.refetch();
  };

  return (
    <>
      {catalogs.map((catalog) => (
        <McpServerMenuSection
          key={catalog.server.id}
          catalog={catalog}
          chatId={chatId}
          busy={busy}
          onPromptClick={onPromptClick}
          onResourceClick={onResourceClick}
        />
      ))}
      {/* A listing that failed is not an empty one: "exposes no prompts" would
          be false for exactly the servers the user is trying to reach. */}
      {failed && (
        <McpLoadFailed retrying={failedQueries.some((query) => query.isFetching)} onRetry={retry} />
      )}
      {!loading && !failed && !hasContent && (
        <p className="text-xs text-fg-muted">{labels.mcpMenuEmpty}</p>
      )}
    </>
  );
}

/** Rows' worth of grey while a listing is on its way, announced once as a status. */
function McpMenuLoading() {
  const { t } = useI18n();
  return (
    <div
      // eslint-disable-next-line jsx-a11y/prefer-tag-over-role -- The status live region announces changes without implying a calculation output.
      role="status"
      className="space-y-1"
    >
      <span className="sr-only">{t.common.loading}</span>
      <Skeleton className="h-8 w-full" />
      <Skeleton className="h-8 w-full" />
    </div>
  );
}

function McpLoadFailed({ retrying, onRetry }: { retrying: boolean; onRetry: () => void }) {
  const { t } = useI18n();
  return (
    <Callout
      tone="danger"
      role="alert"
      title={t.chat.input.mcpLoadFailed}
      action={
        <Button size="sm" variant="secondary" loading={retrying} onClick={onRetry}>
          {t.common.retry}
        </Button>
      }
    />
  );
}

interface McpServerMenuSectionProps {
  catalog: McpServerCatalog;
  chatId: string | null;
  busy: boolean;
  onPromptClick: (serverId: string, prompt: McpPromptDescriptor) => void;
  onResourceClick: (serverId: string, uri: string) => void;
}

function McpServerMenuSection({
  catalog,
  chatId,
  busy,
  onPromptClick,
  onResourceClick,
}: McpServerMenuSectionProps) {
  const { t } = useI18n();
  const labels = t.chat.input;
  const { server, prompts, resources } = catalog;

  if (catalog.loading) {
    return (
      <div className="space-y-2">
        <McpServerName>{server.name}</McpServerName>
        <McpMenuLoading />
      </div>
    );
  }
  // A tools-only server (both capabilities unsupported) has nothing to offer.
  // The menu says so once, for all of them, rather than each leaving a gap.
  if (prompts.length === 0 && resources.length === 0) return null;

  return (
    <div className="space-y-2">
      <McpServerName>{server.name}</McpServerName>

      {prompts.length > 0 && (
        <div className="space-y-1">
          <p className="text-xs font-medium text-fg-muted">{labels.mcpPromptsSection}</p>
          {prompts.map((prompt) => (
            <McpEntryButton
              key={prompt.name}
              icon={<SquareSlash size={ICON_MD} />}
              title={prompt.name}
              detail={prompt.description}
              busy={busy}
              onClick={() => onPromptClick(server.id, prompt)}
            />
          ))}
        </div>
      )}

      {resources.length > 0 && (
        <div className="space-y-1">
          <p className="text-xs font-medium text-fg-muted">{labels.mcpResourcesSection}</p>
          {!chatId && <p className="px-2 text-xs text-fg-muted">{labels.mcpNeedsChat}</p>}
          {resources.map((resource) => (
            <McpEntryButton
              key={resource.uri}
              icon={<FileText size={ICON_MD} />}
              title={resource.name}
              detail={resource.uri}
              busy={busy}
              disabled={!chatId}
              onClick={() => onResourceClick(server.id, resource.uri)}
            />
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * A server's name over its entries. Not a second `MicroLabel`: the popover's own
 * title is one, and two upper-case mono lines in a row read as one heading
 * wrapped. A server is content, so it is drawn heavier than the `Prompts` and
 * `Resources` labels beneath it and in the text colour.
 */
function McpServerName({ children }: { children: ReactNode }) {
  return <p className="truncate text-sm font-semibold text-fg">{children}</p>;
}

/** One insertable prompt or attachable resource: a glyph, a name and a one-line detail. */
function McpEntryButton({
  icon,
  title,
  detail,
  busy,
  disabled = false,
  onClick,
}: {
  icon: ReactNode;
  title: string;
  detail?: string | null;
  /** An entry is being read. Not `disabled`, which would drop the focus and Escape with it. */
  busy: boolean;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      aria-disabled={busy || undefined}
      onClick={busy ? undefined : onClick}
      className="flex w-full items-start gap-2 rounded-sm px-2 py-1.5 text-left transition-colors hover:bg-fill-hover disabled:cursor-not-allowed disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
    >
      <span className="mt-0.5 shrink-0 text-fg-muted">{icon}</span>
      <span className="min-w-0">
        <span className="block truncate text-sm font-medium text-fg">{title}</span>
        {detail ? <span className="block truncate text-xs text-fg-muted">{detail}</span> : null}
      </span>
    </button>
  );
}

export interface McpPromptArgumentDialogProps {
  prompt: McpPromptDescriptor;
  busy: boolean;
  errorText: string | null;
  onCancel: () => void;
  onSubmit: (values: Record<string, string>) => void;
}

export function McpPromptArgumentDialog({
  prompt,
  busy,
  errorText,
  onCancel,
  onSubmit,
}: McpPromptArgumentDialogProps) {
  const { t } = useI18n();
  const labels = t.chat.input;
  const [values, setValues] = useState<Record<string, string>>({});
  const missing = missingRequiredMcpArguments(prompt.arguments, values);

  return (
    <Dialog
      size="sm"
      title={labels.mcpPromptArgsTitle}
      description={<span className="block truncate font-mono text-xs">{prompt.name}</span>}
      onSubmit={(event) => {
        event.preventDefault();
        if (missing.length === 0) onSubmit(values);
      }}
      onClose={onCancel}
      notice={errorText ? <Callout tone="danger" role="alert" title={errorText} /> : undefined}
      footer={
        <>
          <Button variant="secondary" type="button" onClick={onCancel}>
            {labels.mcpPromptCancel}
          </Button>
          <Button type="submit" loading={busy} disabled={missing.length > 0}>
            {labels.mcpPromptInsert}
          </Button>
        </>
      }
    >
      {prompt.arguments.map((argument) => (
        <label key={argument.name} className="block space-y-1">
          <span className="flex items-center gap-2 text-sm font-medium text-fg">
            {argument.name}
            {argument.required && <Badge variant="neutral">{labels.mcpArgRequired}</Badge>}
          </span>
          <input
            type="text"
            value={values[argument.name] ?? ''}
            onChange={(event) =>
              setValues((current) => ({ ...current, [argument.name]: event.target.value }))
            }
            className={FIELD_CLASS}
          />
          {argument.description && (
            <span className="block text-xs text-fg-muted">{argument.description}</span>
          )}
        </label>
      ))}
    </Dialog>
  );
}
