/**
 * Built-in tool: list_directory
 * Lists files and directories at a given path.
 */

import { getOptionalString } from '../arg-parsing';
import { registerTool } from '../registry';
import type { ToolContext } from '../types';
import {
  getRequiredPathArg,
  openFsCall,
  pathPolicyParameterDescriptors,
  resolveAndValidatePath,
  runtimePathPolicy,
} from './_fs-utils';

const LIST_DIRECTORY_TOOL_NAME = 'list_directory';

export interface ListDirectoryToolArgs {
  path?: string;
}

interface ListDirectoryEntry {
  name: string;
  type: 'file' | 'directory';
}

export interface ListDirectoryToolResult {
  path: string;
  entries: ListDirectoryEntry[];
}

const definition = {
  name: LIST_DIRECTORY_TOOL_NAME,
  description:
    'Lists files and directories at a given path. Use this when the user asks to explore, browse, or see what is inside a folder.',
  parameters: {
    type: 'object',
    properties: {
      path: {
        type: 'string',
        description:
          'Absolute path, ~ path, or path relative to the chat working directory. Omit or pass null to list the chat working directory.',
      },
    },
    required: [],
    additionalProperties: false,
  },
};

export async function executeListDirectory(
  args: ListDirectoryToolArgs,
  context: ToolContext
): Promise<ListDirectoryToolResult> {
  const path = getRequiredPathArg(args.path ?? context.workdir, 'path');
  const { fs, options, callOptions } = await openFsCall(context);
  const resolvedPath = resolveAndValidatePath(path, options);

  const result = await fs.listDirectory(
    { inputPath: path, resolvedPath, ...runtimePathPolicy(options) },
    callOptions
  );
  return { ...result, entries: [...result.entries] };
}

// Migrated from ESLint
async function execute(
  args: Record<string, unknown>,
  context: ToolContext
): Promise<ListDirectoryToolResult> {
  const path = getOptionalString(args.path, 'path');
  return executeListDirectory({ ...(path ? { path } : {}) }, context);
}

/** Registers this built-in tool. // Usage: register() */
export function register(): void {
  registerTool({
    definition,
    settings: {
      title: 'List directory',
      description: 'Allows the AI to list files and directories on disk.',
      category: 'system',
      enabledByDefault: true,
      canDisable: true,
      retrySafety: 'safe_read',
      requiredCapabilities: ['fsRead'],
      defaultParameters: {
        allowedPaths: [],
        deniedPaths: [],
      },
      parameterDescriptors: pathPolicyParameterDescriptors(
        'List of paths the tool is allowed to access. Leave empty to allow all.',
        'List of paths the tool is denied from accessing. Leave empty to deny none.'
      ),
    },
    execute,
  });
}
