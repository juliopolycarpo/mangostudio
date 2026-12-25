import { withoutKeys } from './without-keys';

/** Google nests its answer in `error`, and at times puts that whole JSON in `message` again. */
const MAX_NESTING = 3;

/**
 * What a vendor said was wrong, for the transcript and the client. Google's SDK gives the whole
 * JSON answer as the error's message; only the sentence in it is for a person. Text around the
 * JSON stays, and so does JSON of another shape. Keys that the text quotes are replaced.
 *
 * @example
 * vendorErrorText('{"error":{"code":400,"message":"Blocked.","status":"INVALID"}}'); // 'Blocked.'
 * vendorErrorText('429 {"error":{"message":"Slow down."}}'); // '429 Slow down.'
 */
export function vendorErrorText(text: string): string {
  let sentence = text;
  for (let depth = 0; depth < MAX_NESTING; depth += 1) {
    const start = sentence.indexOf('{');
    const message = start < 0 ? undefined : errorMessageIn(sentence.slice(start));
    if (message === undefined) break;
    sentence = sentence.slice(0, start) + message;
  }
  return withoutKeys(sentence);
}

function errorMessageIn(json: string): string | undefined {
  try {
    const { error } = JSON.parse(json) as { error?: { message?: unknown } | null };
    const message = error?.message;
    return typeof message === 'string' && message.trim() ? message.trim() : undefined;
  } catch {
    return undefined;
  }
}
