import type { LoadedMessages } from '@mangostudio/shared/i18n';
import type {
  ToolParameterDescriptor,
  ToolSettingsDescriptor,
} from '@mangostudio/shared/tool-settings';

type ToolMessages = LoadedMessages<'settings'>['settings']['tools'];

function entryFor<Entry>(entries: Readonly<Record<string, Entry>>, key: string): Entry | undefined {
  return Object.hasOwn(entries, key) ? entries[key] : undefined;
}

/**
 * A tool's name and description in the reader's language, or the English the hub sent for a tool
 * the dictionary does not have (an MCP tool, one a newer hub added).
 *
 * @example toolText(descriptor, t.settings.tools).title; // 'Ler arquivo'
 */
export function toolText(
  { name, title, description }: Pick<ToolSettingsDescriptor, 'name' | 'title' | 'description'>,
  messages: ToolMessages
): { readonly title: string; readonly description: string } {
  return entryFor(messages.builtin, name) ?? { title, description };
}

/**
 * Only the name, for lists that show no description, with the same fallback as {@link toolText}.
 *
 * @example toolTitle({ name: 'read_file', title: 'Read file' }, t.settings.tools); // 'Ler arquivo'
 */
export function toolTitle(
  { name, title }: Pick<ToolSettingsDescriptor, 'name' | 'title'>,
  messages: ToolMessages
): string {
  return entryFor(messages.builtin, name)?.title ?? title;
}

/**
 * A parameter's label and description in the reader's language, with the same fallback as
 * {@link toolText}. A text written for this tool wins over the one its parameter name shares.
 *
 * @example toolParameterText('glob', descriptor, t.settings.tools).label; // 'Caminhos permitidos'
 */
export function toolParameterText(
  toolName: string,
  { name, label, description }: Pick<ToolParameterDescriptor, 'name' | 'label' | 'description'>,
  messages: ToolMessages
): { readonly label: string; readonly description?: string } {
  if (!Object.hasOwn(messages.builtin, toolName)) return { label, description };
  const ofTool = entryFor<ToolMessages['parametersOf'][keyof ToolMessages['parametersOf']]>(
    messages.parametersOf,
    toolName
  );
  return (
    (ofTool && entryFor(ofTool, name)) ??
    entryFor(messages.parameters, name) ?? { label, description }
  );
}
