/**
 * Built-in tool: get_current_datetime
 * Returns the current date and time in the requested timezone and locale.
 */

import { isValidToolParameterText } from '@mangostudio/shared/tool-settings';

import { getOptionalString, getStringSetting } from '../arg-parsing';
import { registerTool } from '../registry';
import type { ToolContext } from '../types';

export interface GetCurrentDatetimeResult {
  isoUtc: string;
  unixMs: number;
  timezone: string;
  locale: string;
  localDateTime: string;
  offset: string;
}

const definition = {
  name: 'get_current_datetime',
  description:
    'Returns the current date and time. Use this whenever the user asks about the current time, date, day of the week, or any time-sensitive information.',
  parameters: {
    type: 'object',
    properties: {
      timezone: {
        type: 'string',
        description:
          'IANA timezone name (e.g. "America/Sao_Paulo", "Europe/London"). Omit or pass null to use the configured default.',
      },
      locale: {
        type: 'string',
        description:
          'BCP 47 locale tag for output formatting (e.g. "pt-BR", "en-US"). Omit or pass null to use the configured default.',
      },
    },
    required: [],
    additionalProperties: false,
  },
};

function execute(
  args: Record<string, unknown>,
  context: ToolContext
): Promise<GetCurrentDatetimeResult> {
  // The argument is model output and is rejected when malformed; the parameter
  // behind it is a stored setting and falls back instead.
  const timezone =
    getOptionalString(args.timezone, 'timezone') ??
    getStringSetting(context.parameters.timezone) ??
    'UTC';
  const locale =
    getOptionalString(args.locale, 'locale') ??
    getStringSetting(context.parameters.locale) ??
    'en-US';

  if (!isValidToolParameterText('timezone', timezone)) {
    throw new Error(`Invalid timezone: "${timezone}"`);
  }
  if (!isValidToolParameterText('locale', locale)) throw new Error(`Invalid locale: "${locale}"`);

  const now = new Date();
  const unixMs = now.getTime();
  const isoUtc = now.toISOString();

  const localFormatter = new Intl.DateTimeFormat(locale, {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });

  const localDateTime = localFormatter.format(now);

  // Extract short UTC offset (e.g. "GMT-3")
  const offsetFormatter = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    timeZoneName: 'shortOffset',
  });
  const parts = offsetFormatter.formatToParts(now);
  const offset = parts.find((p) => p.type === 'timeZoneName')?.value ?? 'UTC';

  return Promise.resolve({ isoUtc, unixMs, timezone, locale, localDateTime, offset });
}

/** Registers this built-in tool. // Usage: register() */
export function register(): void {
  registerTool({
    definition,
    settings: {
      title: 'Current date and time',
      description: 'Returns the current date and time for a configured locale and timezone.',
      category: 'system',
      enabledByDefault: true,
      canDisable: true,
      retrySafety: 'safe_read',
      defaultParameters: { timezone: 'UTC', locale: 'en-US' },
      parameterDescriptors: [
        {
          name: 'timezone',
          label: 'Default timezone',
          description: 'IANA timezone used when the model does not provide one.',
          type: 'string',
          format: 'timezone',
          required: true,
          defaultValue: 'UTC',
        },
        {
          name: 'locale',
          label: 'Default locale',
          description: 'BCP 47 locale used when the model does not provide one.',
          type: 'string',
          format: 'locale',
          required: true,
          defaultValue: 'en-US',
        },
      ],
    },
    execute,
  });
}
