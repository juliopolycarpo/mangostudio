// CLI argument parsing shared by the script runners: workspace selection plus
// generic boolean/value flags and positional collection.

import { ALL_WORKSPACE_NAMES, type WorkspaceName } from './config';
import { error } from './log';

export interface ParsedArgs {
  workspaces: WorkspaceName[];
  /**
   * Workspaces the caller named with their own flag (`--frontend`, `--api`, …),
   * before `--all` or the default expand `workspaces` to every name. For
   * messaging that should react to what the user typed, not to the expansion.
   */
  explicitWorkspaces: WorkspaceName[];
  includeRoot: boolean;
  /**
   * Whether the caller typed `--root`. `includeRoot` is also true for `--all`
   * and for the default selection, where nobody asked for the root.
   */
  explicitRoot: boolean;
  flags: Record<string, boolean>;
  values: Record<string, string>;
  positional: string[];
  usedDefaultSelection: boolean;
}

export interface ParseArgsOptions {
  booleanFlags?: string[];
  valueFlags?: string[];
  /**
   * Boolean flags that name a lane of their own (`--rust`). Like a workspace
   * flag, one of these alone is a selection, so the every-workspace default
   * does not apply: `check --rust` runs the Rust lane and nothing else.
   */
  selectionFlags?: string[];
}

/**
 * Parse process.argv into workspace selection, flags, and positional args.
 * No selection flags defaults to every workspace plus root.
 * `args` defaults to the process arguments; tests pass their own.
 * // Usage: const { workspaces, flags } = parseArgs({ booleanFlags: ['--staged'] });
 */
export function parseArgs(
  options: ParseArgsOptions = {},
  args: readonly string[] = process.argv.slice(2)
): ParsedArgs {
  const selectionFlags = new Set(options.selectionFlags ?? []);
  const booleanFlags = new Set(['--help', ...(options.booleanFlags ?? []), ...selectionFlags]);
  const valueFlags = new Set(options.valueFlags ?? []);
  const workspaces: WorkspaceName[] = [];
  let includeRoot = false;
  let allExplicit = false;
  const flags: Record<string, boolean> = {};
  const values: Record<string, string> = {};
  const positional: string[] = [];

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];

    if (arg === '--frontend') workspaces.push('frontend');
    else if (arg === '--api') workspaces.push('api');
    else if (arg === '--shared') workspaces.push('shared');
    else if (arg === '--root') includeRoot = true;
    else if (arg === '--all') allExplicit = true;
    else if (booleanFlags.has(arg)) flags[arg] = true;
    else if (arg.startsWith('--')) {
      // Split at the first `=` only: a value such as a path may contain more.
      const separator = arg.indexOf('=');
      const flagName = separator === -1 ? arg : arg.slice(0, separator);
      const inlineValue = separator === -1 ? undefined : arg.slice(separator + 1);
      if (valueFlags.has(flagName)) {
        const nextValue = inlineValue ?? args[index + 1];
        if (!nextValue || (inlineValue === undefined && nextValue.startsWith('--'))) {
          positional.push(arg);
          continue;
        }

        values[flagName] = nextValue;
        if (inlineValue === undefined) {
          index += 1;
        }
      } else {
        positional.push(arg);
      }
    } else positional.push(arg);
  }

  const namesLane = [...selectionFlags].some((flag) => flags[flag]);

  // Default: --all (all workspaces + root)
  const usedDefaultSelection =
    workspaces.length === 0 && !includeRoot && !allExplicit && !namesLane;
  const all = allExplicit || usedDefaultSelection;

  return {
    workspaces: all ? [...ALL_WORKSPACE_NAMES] : workspaces,
    explicitWorkspaces: workspaces,
    includeRoot: all || includeRoot,
    explicitRoot: includeRoot,
    flags,
    values,
    positional,
    usedDefaultSelection,
  };
}

/** Print an error and exit non-zero. // Usage: fatal('Unknown flag'); */
export function fatal(msg: string): never {
  error(msg);
  process.exit(1);
}

/**
 * The integer a flag was given, or `fallback` without one. Exits naming the flag when the value is
 * not an integer of at least `minimum`.
 * // Usage: const runs = integerFlag('--runs', values['--runs'], 15);
 */
export function integerFlag(
  flag: string,
  raw: string | undefined,
  fallback: number,
  minimum = 1
): number {
  const value = Number(raw ?? fallback);
  if (!Number.isSafeInteger(value) || value < minimum) {
    fatal(`\`${flag}\` must be an integer >= ${minimum} | received: ${raw}`);
  }
  return value;
}

/** Abort if any positional args were left unconsumed. */
export function assertNoUnexpectedArguments(positional: string[]): void {
  if (positional.length > 0) {
    fatal(`Unknown argument(s): ${positional.join(' ')}`);
  }
}

type ScriptArgsOptions = Pick<ParseArgsOptions, 'booleanFlags' | 'valueFlags'> & {
  /** Positional arguments the script takes; none unless it says so. */
  maxPositionals?: number;
};

/**
 * Parse the arguments of a script that has no workspace selection. Unlike
 * `parseArgs` it refuses the scope flags (`--api`, `--all`, …) and anything else
 * it does not know: an ignored `--baselien path.json` would print a bundle report
 * with no baseline, which reads as a clean diff.
 * // Usage: const { flags, values } = parseScriptArgs({ valueFlags: ['--dist'] }, USAGE);
 */
export function parseScriptArgs(
  options: ScriptArgsOptions,
  usage: string,
  args: readonly string[] = process.argv.slice(2)
): Pick<ParsedArgs, 'flags' | 'values' | 'positional'> {
  const { flags, values, positional, usedDefaultSelection } = parseArgs(options, args);
  if (flags['--help']) {
    console.log(usage);
    process.exit(0);
  }
  // `parseArgs` leaves a flag it does not know among the positionals.
  const unknown = positional.filter((arg) => arg.startsWith('-'));
  const tooMany = positional.length > (options.maxPositionals ?? 0);
  if (unknown.length > 0 || tooMany || !usedDefaultSelection) {
    const refused = positional.length > 0 ? positional : args;
    throw new Error(`Unknown or incomplete argument(s): ${refused.join(' ')}\n${usage}`);
  }
  return { flags, values, positional };
}

/**
 * `parseScriptArgs` for a script a person runs: a refused argument ends the run
 * with the message and no stack trace.
 * // Usage: const { flags } = parseScriptArgsOrExit({}, 'Usage: bun run verify');
 */
export function parseScriptArgsOrExit(
  options: ScriptArgsOptions,
  usage: string,
  args?: readonly string[]
): ReturnType<typeof parseScriptArgs> {
  try {
    return parseScriptArgs(options, usage, args);
  } catch (caught) {
    fatal(caught instanceof Error ? caught.message : String(caught));
  }
}

/** Read and trim a required environment variable, throwing when it is unset or blank. */
export function requiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required.`);
  return value;
}
