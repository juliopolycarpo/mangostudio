import type { ToolParameterFormat } from './schemas';

/**
 * Whether `Intl` knows `value` as the timezone or locale a text parameter must name. The date tool,
 * the hub that saves its settings and the page that edits them all ask this.
 *
 * @example isValidToolParameterText('timezone', 'America/Sao_Paulo'); // true
 */
export function isValidToolParameterText(format: ToolParameterFormat, value: string): boolean {
  try {
    if (format === 'timezone') new Intl.DateTimeFormat('en-US', { timeZone: value });
    else new Intl.DateTimeFormat(value);
    return true;
  } catch {
    return false;
  }
}
