/**
 * Built-in tool: glob
 * Returns filesystem paths matching a glob pattern through the selected runtime.
 */

import type { RuntimeGlobResult } from '@mangostudio/shared/runtime-contract';

import { clampIntegerSetting, getOptionalString, getRequiredString } from '../arg-parsing';
import { registerTool } from '../registry';
import type { ToolContext } from '../types';
import {
  createResultPathReporter,
  normalizePathValidationSettings,
  openFsCall,
  PathAccessError,
  pathPolicyParameterDescriptors,
  type PathValidationSettings,
  resolveAndValidatePath,
  type ResolvePathOptions,
  runtimePathPolicy,
} from './_fs-utils';

const GLOB_TOOL_NAME = 'glob';

export const GLOB_DEFAULT_MAX_RESULTS = 200;
export const GLOB_MIN_MAX_RESULTS = 1;
export const GLOB_MAX_MAX_RESULTS = 5_000;

export interface GlobToolArgs {
  pattern: string;
  cwd?: string;
}

export type GlobToolResult = RuntimeGlobResult;

export interface GlobToolSettings extends PathValidationSettings {
  maxResults: number;
  includeDotfiles: boolean;
  absolute: boolean;
}

const definition = {
  name: GLOB_TOOL_NAME,
  description:
    'Finds files and directories whose paths match a glob pattern (e.g. "**/*.ts", "src/**/*.{ts,tsx}"). ' +
    'Use this when the user asks to locate files by name or extension, or to enumerate paths matching a shape. ' +
    'Each match is relative to the chat working directory rather than to cwd — absolute when it lies outside, ' +
    'when no working directory is bound, or when absolute is true — so it can be passed straight to another tool. ' +
    'Directories named node_modules are not searched unless pattern or cwd names node_modules; ' +
    'skippedNodeModules in the result counts the ones left out. ' +
    'Hidden files and folders are left out unless pattern or cwd names them (".github/**"); ' +
    'skippedHidden in the result counts them.',
  parameters: {
    type: 'object',
    properties: {
      pattern: {
        type: 'string',
        minLength: 1,
        description:
          'Glob pattern. Supports *, **, ?, [] and {a,b}. A leading ! excludes what the rest of the pattern matches ("!**/*.test.ts"). Evaluated against paths relative to cwd, so "*.ts" matches only directly in cwd and "**/*.ts" at any depth.',
      },
      cwd: {
        type: 'string',
        description:
          'Absolute path, ~ path, or path relative to the chat working directory. Omit or pass null to search the chat working directory.',
      },
    },
    required: ['pattern'],
    additionalProperties: false,
  },
};

export function normalizeGlobToolSettings(parameters: Record<string, unknown>): GlobToolSettings {
  return {
    ...normalizePathValidationSettings(parameters),
    maxResults: clampIntegerSetting(
      parameters.maxResults,
      GLOB_DEFAULT_MAX_RESULTS,
      GLOB_MIN_MAX_RESULTS,
      GLOB_MAX_MAX_RESULTS
    ),
    includeDotfiles: parameters.includeDotfiles === true,
    absolute: parameters.absolute === true,
  };
}

export async function executeGlob(
  args: GlobToolArgs,
  context: ToolContext
): Promise<GlobToolResult> {
  const settings = normalizeGlobToolSettings(context.parameters);
  const { fs, options, callOptions } = await openFsCall(context, settings);
  const cwd = resolveCwd(args.cwd, options, context);

  const result = await fs.glob(
    {
      pattern: args.pattern,
      cwd,
      maxResults: settings.maxResults,
      includeDotfiles: settings.includeDotfiles,
      absolute: settings.absolute,
      ...runtimePathPolicy(options),
    },
    callOptions
  );

  // The runtime answers relative to the search root, which is only the working
  // directory when the caller passed no cwd. Re-anchoring here is what keeps a
  // match feedable straight into read_file. The `absolute` setting is the
  // documented opt-out and stays exactly what it says.
  if (settings.absolute) return { ...result, matches: [...result.matches] };
  const report = createResultPathReporter(cwd, options);
  return { ...result, matches: result.matches.map(report) };
}

/**
 * The hub's own working directory is not a legal answer here: the search runs
 * on the environment, whose filesystem need not contain it at all. With no cwd
 * argument and no workdir bound to the chat there is nothing to search, which
 * is the same conclusion every other filesystem tool reaches for a relative
 * path it cannot anchor.
 */
function resolveCwd(
  input: string | undefined,
  options: ResolvePathOptions,
  context: ToolContext
): string {
  const policy = context.workdirPolicy;
  const base = input?.trim() || (policy?.restricted ? policy.root : context.workdir);
  if (!base) {
    throw new PathAccessError(
      'No directory to search: this chat has no working directory bound. Pass an absolute cwd.'
    );
  }
  return resolveAndValidatePath(base, options);
}

function execute(args: Record<string, unknown>, context: ToolContext): Promise<GlobToolResult> {
  const pattern = getRequiredString(args.pattern, 'pattern');
  const cwd = getOptionalString(args.cwd, 'cwd');
  return executeGlob({ pattern, ...(cwd ? { cwd } : {}) }, context);
}

/** Registers this built-in tool. // Usage: register() */
export function register(): void {
  registerTool({
    definition,
    settings: {
      title: 'Glob',
      description: 'Allows the AI to find files and directories by glob pattern.',
      category: 'system',
      enabledByDefault: true,
      canDisable: true,
      retrySafety: 'safe_read',
      requiredCapabilities: ['fsRead'],
      defaultParameters: {
        allowedPaths: [],
        deniedPaths: [],
        maxResults: GLOB_DEFAULT_MAX_RESULTS,
        includeDotfiles: false,
        absolute: false,
      },
      parameterDescriptors: [
        ...pathPolicyParameterDescriptors(
          'Paths the tool may scan. Leave empty to allow all.',
          'Paths the tool must not scan. Leave empty to deny none.'
        ),
        {
          name: 'maxResults',
          label: 'Maximum matches',
          description: 'Caps the number of paths returned by a single call.',
          type: 'number',
          required: true,
          defaultValue: GLOB_DEFAULT_MAX_RESULTS,
          min: GLOB_MIN_MAX_RESULTS,
          max: GLOB_MAX_MAX_RESULTS,
        },
        {
          name: 'includeDotfiles',
          label: 'Include dotfiles',
          description: 'When enabled, files and directories starting with "." are also matched.',
          type: 'boolean',
          required: true,
          defaultValue: false,
        },
        {
          name: 'absolute',
          label: 'Return absolute paths',
          description: 'When enabled, results are absolute paths instead of relative to cwd.',
          type: 'boolean',
          required: true,
          defaultValue: false,
        },
      ],
    },
    execute,
  });
}
