/** The rules an environment's id and name follow while a form is being filled in. */

/** Mirrors `EnvironmentIdSchema`; the server is still the authority. */
const ENVIRONMENT_ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const ENVIRONMENT_ID_MAX_LENGTH = 63;
export const ENVIRONMENT_NAME_MAX_LENGTH = 80;

/** Whether what was typed can never be an id. A blank one is unfinished, not wrong. */
export function isEnvironmentIdMalformed(id: string): boolean {
  return id.length > 0 && !ENVIRONMENT_ID_PATTERN.test(id);
}

/** Derives an id from a name so the common case needs one field, not two. */
export function suggestEnvironmentId(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, ENVIRONMENT_ID_MAX_LENGTH)
      // The cut can land just after an internal dash, and a trailing one fails
      // the pattern — leaving submit disabled over an id the user never typed.
      .replace(/-+$/, '')
  );
}
