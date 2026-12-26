/** The enabled-model list after one model is switched. */
export function withModelSwitched(
  enabledModels: string[],
  modelId: string,
  enabled: boolean
): string[] {
  if (!enabled) return enabledModels.filter((id) => id !== modelId);
  return enabledModels.includes(modelId) ? enabledModels : [...enabledModels, modelId];
}
