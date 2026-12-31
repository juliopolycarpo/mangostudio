import { getAllTools } from '../../src/services/tools/registry';

/** The names of every registered tool, sorted. */
export function registeredToolNames(): string[] {
  return getAllTools()
    .map((tool) => tool.definition.name)
    .sort();
}
