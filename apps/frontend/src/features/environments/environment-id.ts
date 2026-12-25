import { suggestSlug } from '@/lib/suggest-slug';

/** The rules an environment's id and name follow while a form is being filled in. */

/** Mirrors `EnvironmentIdSchema`; the server is still the authority. */
const ENVIRONMENT_ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const ENVIRONMENT_ID_MAX_LENGTH = 63;
export const ENVIRONMENT_NAME_MAX_LENGTH = 80;

/** Whether what was typed can never be an id. A blank one is unfinished, not wrong. */
export function isEnvironmentIdMalformed(id: string): boolean {
  return id.length > 0 && !ENVIRONMENT_ID_PATTERN.test(id);
}

/** The id the form fills in for a name until the user types one. */
export function suggestEnvironmentId(name: string): string {
  return suggestSlug(name, ENVIRONMENT_ID_MAX_LENGTH);
}
