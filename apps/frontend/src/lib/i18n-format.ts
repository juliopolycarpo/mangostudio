/**
 * Placeholder substitution for message templates.
 *
 * Shared by every feature that renders a `{name}` template, so a template and
 * the function that fills it in stay one contract instead of one copy per
 * feature drifting apart.
 */

/**
 * Substitutes `{key}` placeholders in a template. Unknown placeholders are left
 * untouched so a template that outruns its caller degrades to something
 * readable instead of rendering `undefined`.
 *
 * // Usage: formatMessage(t.library.matrix.selectRow, { resource: 'gh' })
 */
export function formatMessage(template: string, params: Record<string, string> = {}): string {
  return template.replace(/\{(\w+)\}/g, (match, key: string) => params[key] ?? match);
}

const listFormatters = new Map<string, Intl.ListFormat>();

/**
 * "Claude Code, Codex and Cursor" in the active locale.
 *
 * `Intl` rather than joining on `', '` because the conjunction and the serial
 * comma are both locale rules, and a hand-rolled join gets Portuguese wrong
 * ("e", no Oxford comma) the moment the locale switches. Cached per locale for
 * the same reason {@link formatRelativeTime}'s formatter is.
 */
export function formatList(items: readonly string[], locale: string): string {
  const cached = listFormatters.get(locale);
  const formatter = cached ?? new Intl.ListFormat(locale, { style: 'long', type: 'conjunction' });
  if (!cached) listFormatters.set(locale, formatter);
  return formatter.format(items);
}

const clockTimeFormatters = new Map<string, Intl.DateTimeFormat>();

/**
 * "3:07 PM" in English, "15:07" in Portuguese — the clock time a chat message
 * was sent, in the viewer's time zone.
 *
 * The 12- or 24-hour clock is a locale rule, so a fixed pattern would print
 * English meridiems to every locale. Cached per locale because the chat feed
 * formats one timestamp per rendered turn.
 *
 * // Usage: formatClockTime(msg.timestamp, locale)
 */
export function formatClockTime(timestampMs: number, locale: string): string {
  const cached = clockTimeFormatters.get(locale);
  const formatter =
    cached ?? new Intl.DateTimeFormat(locale, { hour: 'numeric', minute: '2-digit' });
  if (!cached) clockTimeFormatters.set(locale, formatter);
  return formatter.format(timestampMs);
}

const dateTimeFormatters = new Map<string, Intl.DateTimeFormat>();

/**
 * "Nov 14, 2023, 10:13 PM" in English, the locale's medium date and short time,
 * in the viewer's time zone. An invalid timestamp throws `Intl`'s RangeError,
 * so a caller that can hold one checks it first.
 *
 * // Usage: formatDateTime(entry.timestamp, locale)
 */
export function formatDateTime(timestamp: number | Date, locale: string): string {
  const cached = dateTimeFormatters.get(locale);
  const formatter =
    cached ?? new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' });
  if (!cached) dateTimeFormatters.set(locale, formatter);
  return formatter.format(timestamp);
}

const RELATIVE_UNITS: ReadonlyArray<readonly [Intl.RelativeTimeFormatUnit, number]> = [
  ['year', 365 * 24 * 60 * 60 * 1000],
  ['month', 30 * 24 * 60 * 60 * 1000],
  ['day', 24 * 60 * 60 * 1000],
  ['hour', 60 * 60 * 1000],
  ['minute', 60 * 1000],
];

/**
 * One formatter per locale, kept for the process.
 *
 * Constructing an `Intl` formatter costs far more than formatting with one, and
 * the callers are list renders: the command palette maps every chat in the
 * account through here synchronously before its overlay can paint, so an
 * account with hundreds of sessions was paying hundreds of constructions per
 * open. The options never vary, so there is nothing to key on but the locale.
 */
const relativeFormatters = new Map<string, Intl.RelativeTimeFormat>();

function relativeFormatter(locale: string): Intl.RelativeTimeFormat {
  const cached = relativeFormatters.get(locale);
  if (cached) return cached;
  const formatter = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' });
  relativeFormatters.set(locale, formatter);
  return formatter;
}

/**
 * "2 days ago" in the active locale. `Intl` rather than a date library because
 * the whole need is one relative phrase, and the platform already localizes it.
 * Whole units only: rounding up would say "60 minutes ago".
 */
export function formatRelativeTime(
  timestampMs: number,
  locale: string,
  nowMs = Date.now()
): string {
  const elapsed = timestampMs - nowMs;
  const formatter = relativeFormatter(locale);
  for (const [unit, span] of RELATIVE_UNITS) {
    if (Math.abs(elapsed) >= span) return formatter.format(Math.trunc(elapsed / span), unit);
  }
  return formatter.format(Math.trunc(elapsed / 1000), 'second');
}
