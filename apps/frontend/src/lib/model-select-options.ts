import type { SelectOption } from '@/components/ui/Select';

/** The two fields a model contributes to a picker row. */
interface NamedModel {
  readonly modelId: string;
  readonly displayName: string;
}

/**
 * A model picker's option list: the "use whatever the chat is on" row first,
 * then every model in the order the caller lists them. A selected model the
 * catalog no longer carries gets a row of its own in front of the live ones,
 * labelled with its raw id, so the field still shows what is saved.
 *
 * // Usage: modelSelectOptions({ value: '', label: labels.modelCurrent }, preferredModel, catalog.textModels)
 */
export function modelSelectOptions(
  fallback: SelectOption,
  selectedModelId: string,
  models: readonly NamedModel[]
): SelectOption[] {
  const isListed =
    selectedModelId === fallback.value || models.some((model) => model.modelId === selectedModelId);
  return [
    fallback,
    ...(isListed ? [] : [{ value: selectedModelId, label: selectedModelId }]),
    ...models.map((model) => ({ value: model.modelId, label: model.displayName })),
  ];
}
