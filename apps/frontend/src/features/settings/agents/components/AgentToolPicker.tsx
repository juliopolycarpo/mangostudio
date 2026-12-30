import {
  buildMcpServerWildcard,
  parseMcpToolName,
  toolNameMatches,
} from '@mangostudio/shared/mcp/tool-naming';
import type { ToolSettingsDescriptor } from '@mangostudio/shared/tool-settings';

import { CheckboxRow } from '@/components/settings/CheckboxRow';
import { settingsMessages } from '@/features/settings/settings-i18n';
import { toolText } from '@/features/settings/tools/lib/tool-text';
import { useI18n } from '@/hooks/use-i18n';

interface AgentToolPickerProps {
  readonly label: string;
  readonly allToolsLabel: string;
  readonly disabledLabel: string;
  readonly tools: ReadonlyArray<ToolSettingsDescriptor>;
  readonly selectedToolNames: ReadonlyArray<string>;
  readonly disabled?: boolean;
  /** The stored agent allows every tool, so ticking the last box restores that. */
  readonly storedAllTools: boolean;
  readonly onChange: (toolNames: ReadonlyArray<string>) => void;
}

export function AgentToolPicker({
  label,
  allToolsLabel,
  disabledLabel,
  tools,
  selectedToolNames,
  disabled = false,
  storedAllTools,
  onChange,
}: AgentToolPickerProps) {
  const { t } = useI18n(settingsMessages);
  const selected = new Set(selectedToolNames);
  const listedNames = tools.map((tool) => tool.name);

  const tick = (name: string) => {
    const next = [...selectedToolNames, name];
    const nextSet = new Set(next);
    const isEveryBoxTicked = listedNames.every((listed) => toolNameMatches(nextSet, listed));
    onChange(storedAllTools && isEveryBoxTicked ? ['*'] : next);
  };

  /** A `*` or server wildcard that covers `name` becomes the listed tools it stood for. */
  const untick = (name: string) => {
    const server = parseMcpToolName(name)?.serverSlug;
    const wildcard = server ? buildMcpServerWildcard(server) : undefined;
    const expanded = selectedToolNames.flatMap((entry) => {
      if (entry === '*') return listedNames;
      if (entry !== wildcard) return [entry];
      return listedNames.filter((listed) => parseMcpToolName(listed)?.serverSlug === server);
    });
    onChange([...new Set(expanded)].filter((entry) => entry !== name));
  };

  return (
    <fieldset className="min-w-0 space-y-2" disabled={disabled}>
      <legend className="text-sm font-medium text-fg">{label}</legend>
      {tools.length === 0 ? (
        <p className="text-sm text-fg-muted">{disabledLabel}</p>
      ) : (
        <>
          <CheckboxRow
            label={allToolsLabel}
            checked={selected.has('*')}
            onChange={(checked) => onChange(checked ? ['*'] : listedNames)}
          />
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            {tools.map((tool) => (
              <CheckboxRow
                key={tool.name}
                label={toolText(tool, t.settings.tools).title}
                description={tool.name}
                checked={toolNameMatches(selected, tool.name)}
                onChange={(checked) => (checked ? tick(tool.name) : untick(tool.name))}
              />
            ))}
          </div>
        </>
      )}
    </fieldset>
  );
}
