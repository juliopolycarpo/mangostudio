/**
 * Built-in tool: move_file
 * Moves or renames a regular file without overwriting the destination.
 */

import { snapshotCaptureParams, withMutationPersistence } from '../file-mutation-snapshot';
import { registerTool } from '../registry';
import type { ToolContext } from '../types';
import {
  getRequiredPathArg,
  openFsCall,
  PathAccessError,
  pathPolicyParameterDescriptors,
  resolveAndValidatePath,
  runtimePathPolicy,
} from './_fs-utils';

const MOVE_FILE_TOOL_NAME = 'move_file';

export interface MoveFileToolArgs {
  from: string;
  to: string;
}

export interface MoveFileToolResult {
  from: string;
  to: string;
  moved: true;
}

const definition = {
  name: MOVE_FILE_TOOL_NAME,
  description:
    'Moves or renames a regular file, including across filesystems. Both paths must be ' +
    'allowed, missing destination directories are created, and an existing destination is ' +
    'never overwritten. The source does not need to be read first.',
  parameters: {
    type: 'object',
    properties: {
      from: {
        type: 'string',
        description:
          'Existing source path. May be absolute, a ~ path, or relative to the chat working directory.',
      },
      to: {
        type: 'string',
        description:
          'New destination path. May be absolute, a ~ path, or relative to the chat working directory.',
      },
    },
    required: ['from', 'to'],
    additionalProperties: false,
  },
};

export async function executeMoveFile(
  args: MoveFileToolArgs,
  context: ToolContext
): Promise<MoveFileToolResult> {
  const { fs, options: validationOptions, callOptions } = await openFsCall(context);
  const from = resolveAndValidatePath(args.from, validationOptions);
  const to = resolveAndValidatePath(args.to, validationOptions);

  if (from === to) {
    throw new PathAccessError('Source and destination must be different paths.');
  }

  const snapshotParams = await snapshotCaptureParams(context);
  const { result } = await withMutationPersistence(context, [from, to], () =>
    fs.moveFile(
      {
        chatId: context.chatId,
        inputFrom: args.from,
        inputTo: args.to,
        resolvedFrom: from,
        resolvedTo: to,
        ...snapshotParams,
        ...runtimePathPolicy(validationOptions),
      },
      callOptions
    )
  );
  return result;
}

function execute(args: Record<string, unknown>, context: ToolContext): Promise<MoveFileToolResult> {
  const from = getRequiredPathArg(args.from, 'from');
  const to = getRequiredPathArg(args.to, 'to');
  return executeMoveFile({ from, to }, context);
}

/** Registers this built-in tool. // Usage: register() */
export function register(): void {
  registerTool({
    definition,
    settings: {
      title: 'Move file',
      description:
        'Allows the AI to move or rename regular files without overwriting existing paths.',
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
        'List of paths the tool is allowed to move files from and to. Leave empty to allow all.',
        'List of paths the tool is denied from moving files from or to. Leave empty to deny none.'
      ),
    },
    execute,
  });
}
