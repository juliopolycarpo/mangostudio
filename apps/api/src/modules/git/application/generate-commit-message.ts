import type { GenerateCommitMessageResponse, GitStatus } from '@mangostudio/shared/git';
import { parseCommitMessageOutput } from '@mangostudio/shared/git';

import { generateShortText } from '../../generation/application/generate-short-text';
import { GitCliError, isOutputLimitError, runGit } from '../infrastructure/git-cli';
import {
  buildCommitContextWithMetadata,
  describesStagedChanges,
  RECENT_COMMIT_SUBJECTS_LIMIT,
} from './commit-context';

const COMMIT_MESSAGE_MAX_OUTPUT_TOKENS = 512;
/** Width, name width and at most 200 files, so the summary stays far below the runtime's cap. */
const DIFF_SUMMARY_ARG = '--stat=160,120,200';
const NO_HEAD_PATTERN =
  /does not have any commits yet|unknown revision or path not in the working tree/i;

export class EmptyGeneratedCommitMessageError extends Error {
  constructor() {
    super('The model returned an empty commit title.');
    this.name = 'EmptyGeneratedCommitMessageError';
  }
}

export class NoCommitChangesError extends Error {
  constructor() {
    super('The working tree has no changes to describe.');
    this.name = 'NoCommitChangesError';
  }
}

export interface GenerateCommitMessageInput {
  readonly userId: string;
  readonly environmentId: string;
  readonly repoRoot: string;
  readonly status: GitStatus;
  readonly requestedModel?: string;
  readonly preferredModel: string;
  readonly chatModel?: string | null;
  readonly systemPrompt: string;
  readonly maxDiffBytes: number;
  readonly signal?: AbortSignal;
}

/**
 * Reads the diff the message describes. One the runtime will not return whole is
 * replaced by its per-file summary, which still tells the model what changed.
 */
async function readSelectedDiff(
  input: GenerateCommitMessageInput
): Promise<{ text: string; summarized: boolean }> {
  const diff = async (...options: string[]) => {
    const scope = describesStagedChanges(input.status) ? ['--cached'] : [];
    const args = ['diff', ...scope, '--no-ext-diff', '--no-color', ...options];
    const result = await runGit(args, {
      cwd: input.repoRoot,
      signal: input.signal,
      userId: input.userId,
      environmentId: input.environmentId,
    });
    return result.stdout;
  };
  try {
    return { text: await diff(), summarized: false };
  } catch (error) {
    if (!isOutputLimitError(error)) throw error;
    const summary = await diff(DIFF_SUMMARY_ARG);
    return {
      text: `The diff is too large to include. Changed lines per file:\n${summary}`,
      summarized: true,
    };
  }
}

async function recentCommitSubjects(
  root: string,
  input: Pick<GenerateCommitMessageInput, 'userId' | 'environmentId' | 'signal'>
): Promise<string[]> {
  try {
    const result = await runGit(['log', '--format=%s', `-${RECENT_COMMIT_SUBJECTS_LIMIT}`], {
      cwd: root,
      signal: input.signal,
      userId: input.userId,
      environmentId: input.environmentId,
    });
    return result.stdout
      .split('\n')
      .map((subject) => subject.trim())
      .filter(Boolean);
  } catch (error) {
    if (
      error instanceof GitCliError &&
      error.exitCode === 128 &&
      NO_HEAD_PATTERN.test(error.stderr)
    ) {
      return [];
    }
    throw error;
  }
}

function selectedModel(input: GenerateCommitMessageInput): string | undefined {
  return (
    input.requestedModel?.trim() ||
    input.preferredModel.trim() ||
    input.chatModel?.trim() ||
    undefined
  );
}

function hasChanges(status: GitStatus): boolean {
  return (
    status.staged.length > 0 ||
    status.unstaged.length > 0 ||
    status.untracked.length > 0 ||
    status.conflicted.length > 0
  );
}

export async function generateCommitMessageUseCase(
  input: GenerateCommitMessageInput
): Promise<GenerateCommitMessageResponse> {
  if (!hasChanges(input.status)) throw new NoCommitChangesError();

  const [selectedDiff, recentSubjects] = await Promise.all([
    readSelectedDiff(input),
    recentCommitSubjects(input.repoRoot, input),
  ]);
  const commitContext = buildCommitContextWithMetadata({
    status: input.status,
    diff: selectedDiff.text,
    recentSubjects,
    maxDiffBytes: input.maxDiffBytes,
  });

  const { text } = await generateShortText({
    userId: input.userId,
    requestedModel: selectedModel(input),
    prompt: commitContext.context,
    systemPrompt: input.systemPrompt,
    signal: input.signal,
    maxOutputTokens: COMMIT_MESSAGE_MAX_OUTPUT_TOKENS,
  });

  const parsed = parseCommitMessageOutput(text);
  if (!parsed.title) throw new EmptyGeneratedCommitMessageError();
  return { ...parsed, truncated: selectedDiff.summarized || commitContext.truncated };
}
