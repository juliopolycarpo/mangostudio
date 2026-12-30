/**
 * True for a JSON object: not null and not an array.
 *
 * @example
 * if (isRecord(parsed) && typeof parsed.name === 'string') return parsed.name;
 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
