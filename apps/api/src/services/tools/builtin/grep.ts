/**
 * Built-in tool: grep
 * Searches files for lines matching a regular expression.
 */

import { GrepPatternError, type RuntimeGrepResult } from '@mangostudio/shared/runtime-contract';

import {
  clampIntegerSetting,
  getOptionalBoolean,
  getOptionalString,
  getRequiredVerbatimString,
} from '../arg-parsing';
import { registerTool } from '../registry';
import type { ToolContext } from '../types';
import {
  createResultPathReporter,
  getRequiredPathArg,
  normalizePathValidationSettings,
  openFsCall,
  pathPolicyParameterDescriptors,
  type PathValidationSettings,
  resolveAndValidatePath,
  runtimePathPolicy,
} from './_fs-utils';

const GREP_TOOL_NAME = 'grep';

export const GREP_DEFAULT_MAX_RESULTS = 100;
export const GREP_MIN_MAX_RESULTS = 1;
export const GREP_MAX_MAX_RESULTS = 5_000;

export const GREP_DEFAULT_MAX_PER_FILE = 20;
const GREP_MIN_MAX_PER_FILE = 1;
const GREP_MAX_MAX_PER_FILE = 1_000;

export const GREP_DEFAULT_MAX_FILE_BYTES = 1_000_000;
const GREP_MIN_MAX_FILE_BYTES = 1_000;
const GREP_MAX_MAX_FILE_BYTES = 10_000_000;

export { GrepPatternError };

export interface GrepToolArgs {
  pattern: string;
  path?: string;
  glob?: string;
  caseInsensitive?: boolean;
}

export type GrepToolResult = RuntimeGrepResult;

export interface GrepToolSettings extends PathValidationSettings {
  maxResults: number;
  maxMatchesPerFile: number;
  maxFileSizeBytes: number;
  includeDotfiles: boolean;
}

const definition = {
  name: GREP_TOOL_NAME,
  description:
    'Searches files for lines that match a regular expression and returns the file, line number, and line text. ' +
    'Use this when the user asks to find code, strings, or patterns across files. ' +
    'Each reported file is relative to the chat working directory rather than to the searched path — absolute ' +
    'when it lies outside, or when no working directory is bound — so it can be passed straight to another tool. ' +
    'Directories named node_modules are not searched unless path or glob names node_modules; ' +
    'skippedNodeModules in the result counts the ones left out. ' +
    'A folder search also leaves out hidden files and folders, large files, binary files and files it cannot read. ' +
    'The result counts them in skippedHidden, skippedLargeFiles, skippedBinaryFiles and skippedUnreadableFiles, ' +
    'so no matches together with one of these counts does not prove that the text is absent. ' +
    'Name a hidden folder in path or glob (".github/**"), or a large file in path, to search it.',
  parameters: {
    type: 'object',
    properties: {
      pattern: {
        type: 'string',
        minLength: 1,
        description:
          'JavaScript regular expression. Escape special characters when searching for literal text.',
      },
      path: {
        type: 'string',
        description:
          'Absolute path, ~ path, or path relative to the chat working directory. Omit or pass null to search the chat working directory.',
      },
      glob: {
        type: 'string',
        description:
          'Glob filter applied to directory searches. Without a slash it matches file names at any depth ("*.ts"); with one it matches paths relative to the searched folder ("src/**/*.tsx", "./*.ts" for that folder only). A leading ! excludes what the rest matches ("!**/*.test.ts", "!dist/**"). Ignored when path is a single file. Omit or pass null for no filter.',
      },
      caseInsensitive: {
        type: 'boolean',
        description:
          'When true, the regular expression is matched case-insensitively. Omit, pass null, or false for a case-sensitive search.',
      },
    },
    required: ['pattern'],
    additionalProperties: false,
  },
};

export function normalizeGrepToolSettings(parameters: Record<string, unknown>): GrepToolSettings {
  return {
    ...normalizePathValidationSettings(parameters),
    maxResults: clampIntegerSetting(
      parameters.maxResults,
      GREP_DEFAULT_MAX_RESULTS,
      GREP_MIN_MAX_RESULTS,
      GREP_MAX_MAX_RESULTS
    ),
    maxMatchesPerFile: clampIntegerSetting(
      parameters.maxMatchesPerFile,
      GREP_DEFAULT_MAX_PER_FILE,
      GREP_MIN_MAX_PER_FILE,
      GREP_MAX_MAX_PER_FILE
    ),
    maxFileSizeBytes: clampIntegerSetting(
      parameters.maxFileSizeBytes,
      GREP_DEFAULT_MAX_FILE_BYTES,
      GREP_MIN_MAX_FILE_BYTES,
      GREP_MAX_MAX_FILE_BYTES
    ),
    includeDotfiles: parameters.includeDotfiles === true,
  };
}

export async function executeGrep(
  args: GrepToolArgs,
  context: ToolContext
): Promise<GrepToolResult> {
  const settings = normalizeGrepToolSettings(context.parameters);
  const path = getRequiredPathArg(args.path ?? context.workdir, 'path');
  const { fs, options, callOptions } = await openFsCall(context, settings);
  const rootPath = resolveAndValidatePath(path, options);
  const result = await fs.grep(
    {
      pattern: args.pattern,
      inputPath: path,
      resolvedPath: rootPath,
      ...(args.glob ? { glob: args.glob } : {}),
      caseInsensitive: args.caseInsensitive === true,
      maxResults: settings.maxResults,
      maxMatchesPerFile: settings.maxMatchesPerFile,
      maxFileSizeBytes: settings.maxFileSizeBytes,
      includeDotfiles: settings.includeDotfiles,
      ...runtimePathPolicy(options),
    },
    callOptions
  );

  // A directory search answers relative to the search root, so `path: 'src'`
  // used to report `a.ts` for a file that only exists at `src/a.ts`.
  const report = createResultPathReporter(rootPath, options);
  const matches = result.matches.map((match) => ({ ...match, file: report(match.file) }));
  return { ...result, matches };
}

function execute(args: Record<string, unknown>, context: ToolContext): Promise<GrepToolResult> {
  // Verbatim: whitespace is part of the regular expression.
  const pattern = getRequiredVerbatimString(args.pattern, 'pattern');
  const path = getOptionalString(args.path, 'path');
  const glob = getOptionalString(args.glob, 'glob');
  const caseInsensitive = getOptionalBoolean(args.caseInsensitive, 'caseInsensitive');
  return executeGrep(
    {
      pattern,
      ...(path ? { path } : {}),
      ...(glob ? { glob } : {}),
      caseInsensitive: caseInsensitive ?? false,
    },
    context
  );
}

/** Registers this built-in tool. // Usage: register() */
export function register(): void {
  registerTool({
    definition,
    settings: {
      title: 'Grep',
      description: 'Allows the AI to search file contents with regular expressions.',
      category: 'system',
      enabledByDefault: true,
      canDisable: true,
      retrySafety: 'safe_read',
      requiredCapabilities: ['fsRead'],
      defaultParameters: {
        allowedPaths: [],
        deniedPaths: [],
        maxResults: GREP_DEFAULT_MAX_RESULTS,
        maxMatchesPerFile: GREP_DEFAULT_MAX_PER_FILE,
        maxFileSizeBytes: GREP_DEFAULT_MAX_FILE_BYTES,
        includeDotfiles: false,
      },
      parameterDescriptors: [
        ...pathPolicyParameterDescriptors(
          'Paths the tool may search. Leave empty to allow all.',
          'Paths the tool must not search. Leave empty to deny none.'
        ),
        {
          name: 'maxResults',
          label: 'Maximum matches',
          description: 'Caps the total number of matched lines returned across all files.',
          type: 'number',
          required: true,
          defaultValue: GREP_DEFAULT_MAX_RESULTS,
          min: GREP_MIN_MAX_RESULTS,
          max: GREP_MAX_MAX_RESULTS,
        },
        {
          name: 'maxMatchesPerFile',
          label: 'Maximum matches per file',
          description: 'Prevents a single file from filling the result list.',
          type: 'number',
          required: true,
          defaultValue: GREP_DEFAULT_MAX_PER_FILE,
          min: GREP_MIN_MAX_PER_FILE,
          max: GREP_MAX_MAX_PER_FILE,
        },
        {
          name: 'maxFileSizeBytes',
          label: 'Maximum file size (bytes)',
          description:
            'A folder search skips and counts files larger than this to avoid slow scans. A file named directly is searched up to 10 MB.',
          type: 'number',
          required: true,
          defaultValue: GREP_DEFAULT_MAX_FILE_BYTES,
          min: GREP_MIN_MAX_FILE_BYTES,
          max: GREP_MAX_MAX_FILE_BYTES,
        },
        {
          name: 'includeDotfiles',
          label: 'Include dotfiles',
          description: 'When enabled, files and directories starting with "." are also searched.',
          type: 'boolean',
          required: true,
          defaultValue: false,
        },
      ],
    },
    execute,
  });
}
