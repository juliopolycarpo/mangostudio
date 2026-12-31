/** The doctor check row labelled `label`, or a failure naming the missing label. */
export function findCheckRow<Row extends { label: string }>(
  results: readonly Row[],
  label: string
): Row {
  const row = results.find((result) => result.label === label);
  if (!row) throw new Error(`missing check row: ${label}`);
  return row;
}
