/**
 * Built-in tool: create_file
 * Creates a new text file without overwriting an existing path.
 */

import { getRequiredTextArg } from '../arg-parsing';
import { registerTool } from '../registry';
import type { ToolContext } from '../types';
import { getRequiredPathArg, mutateSinglePath, pathPolicyParameterDescriptors } from './_fs-utils';

const CREATE_FILE_TOOL_NAME = 'create_file';

export interface CreateFileToolArgs {
  path: string;
  content: string;
}

export interface CreateFileToolResult {
  path: string;
  bytesWritten: number;
  sha256: string;
}

const definition = {
  name: CREATE_FILE_TOOL_NAME,
  description:
    'Creates a new text file on disk, including missing parent directories. Fails if the ' +
    'path already exists and never overwrites it. After reading an existing file, use ' +
    'edit_file for exact text changes, replace_range for line changes, or write_file to replace it.',
  parameters: {
    type: 'object',
    properties: {
      path: {
        type: 'string',
        description: 'Absolute path, ~ path, or path relative to the chat working directory.',
      },
      content: {
        type: 'string',
        description: 'The exact text content for the new file. May be empty.',
      },
    },
    required: ['path', 'content'],
    additionalProperties: false,
  },
};

export async function executeCreateFile(
  args: CreateFileToolArgs,
  context: ToolContext
): Promise<CreateFileToolResult> {
  const { result } = await mutateSinglePath(context, args.path, (fs, params, callOptions) =>
    fs.createFile(
      {
        ...params,
        content: args.content,
      },
      callOptions
    )
  );
  return result;
}

function execute(
  args: Record<string, unknown>,
  context: ToolContext
): Promise<CreateFileToolResult> {
  const path = getRequiredPathArg(args.path, 'path');
  const content = getRequiredTextArg(args.content, 'content');
  return executeCreateFile({ path, content }, context);
}

/** Registers this built-in tool. // Usage: register() */
export function register(): void {
  registerTool({
    definition,
    settings: {
      title: 'Create file',
      description: 'Allows the AI to create new text files without overwriting existing paths.',
      category: 'system',
      enabledByDefault: true,
      canDisable: true,
      retrySafety: 'confirmation_required',
      requiredCapabilities: ['fsWrite'],
      defaultParameters: {
        allowedPaths: [],
        deniedPaths: [],
      },
      parameterDescriptors: pathPolicyParameterDescriptors(
        'List of paths where the tool is allowed to create files. Leave empty to allow all.',
        'List of paths where the tool is denied from creating files. Leave empty to deny none.'
      ),
    },
    execute,
  });
}
