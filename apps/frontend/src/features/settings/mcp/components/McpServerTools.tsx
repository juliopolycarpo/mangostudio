/**
 * Per-server tool list with enable/disable toggles. The list comes from the
 * server's discovery endpoint, with each tool's saved switch; the toggle write
 * goes through the shared tool-settings API under the namespaced
 * `mcp__<slug>__<tool>` key.
 */

import type { McpServer, McpServerToolsResponse } from '@mangostudio/shared/mcp';
import { useQuery, useQueryClient } from '@tanstack/react-query';

import { SettingsRow } from '@/components/settings/SettingsRow';
import { SettingsLoading } from '@/components/settings/SettingsStates';
import { Callout } from '@/components/ui/Callout';
import { EmptyState } from '@/components/ui/EmptyState';
import { useToast } from '@/components/ui/Toast';
import { ToggleSwitch } from '@/components/ui/Toggle';
import { settingsMessages } from '@/features/settings/settings-i18n';
import {
  useToolSettings,
  useUpdateToolSetting,
} from '@/features/settings/tools/hooks/use-tool-settings';
import { useI18n } from '@/hooks/use-i18n';
import { resolveApiErrorMessage } from '@/lib/utils';

import { mcpServerToolsQueryOptions } from '../queries';

interface McpServerToolsProps {
  server: McpServer;
}

function buildToolSettingsName(serverSlug: string, toolName: string): string {
  return `mcp__${serverSlug}__${toolName}`;
}

export function McpServerTools({ server }: McpServerToolsProps) {
  const { t } = useI18n(settingsMessages);
  const { toast } = useToast();
  const s = t.settings.mcp;

  const toolsQuery = useQuery(mcpServerToolsQueryOptions(server.id));
  const { descriptors } = useToolSettings();
  const { mutate: updateToolSetting, isPending } = useUpdateToolSetting();
  const queryClient = useQueryClient();

  /** Writes the answer into the listing, which would otherwise start the server again to say it. */
  const storeSwitch = (toolName: string, enabled: boolean) => {
    queryClient.setQueryData<McpServerToolsResponse>(
      mcpServerToolsQueryOptions(server.id).queryKey,
      (current) =>
        current && {
          tools: current.tools.map((tool) =>
            tool.name === toolName ? { ...tool, enabled } : tool
          ),
        }
    );
  };

  if (toolsQuery.isLoading) {
    return <SettingsLoading count={2} />;
  }

  const loadError = toolsQuery.error ? <Callout tone="danger">{s.toolsLoadError}</Callout> : null;
  const tools = toolsQuery.data?.tools ?? [];
  if (tools.length === 0) {
    return loadError ?? <EmptyState title={s.noToolsDiscovered} className="min-h-0 py-4" />;
  }

  const enabledByName = new Map(descriptors.map((d) => [d.name, d.enabled]));

  return (
    <>
      {loadError}
      <ul className="divide-y divide-stroke">
        {tools.map((tool) => {
          const settingsName = buildToolSettingsName(server.slug, tool.name);
          // The tool settings list holds only the servers that answer it, and follows other
          // tabs. A server that is off or slow is not in it.
          const enabled = enabledByName.get(settingsName) ?? tool.enabled;
          return (
            <li key={tool.name}>
              <SettingsRow
                as="label"
                className="px-0 py-2"
                label={<span className="break-all font-mono">{tool.name}</span>}
                hint={tool.description}
              >
                <ToggleSwitch
                  checked={enabled}
                  disabled={isPending}
                  onChange={() =>
                    updateToolSetting(
                      { toolName: settingsName, body: { enabled: !enabled } },
                      {
                        onSuccess: (descriptor) => storeSwitch(tool.name, descriptor.enabled),
                        onError: (error) =>
                          toast(resolveApiErrorMessage(error, t.settings.tools.saveError), 'error'),
                      }
                    )
                  }
                  aria-label={tool.name}
                />
              </SettingsRow>
            </li>
          );
        })}
      </ul>
    </>
  );
}
