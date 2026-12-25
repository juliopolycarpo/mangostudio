/**
 * Terminal prompts: a yes/no question, for commands that confirm a
 * destructive or one-way action before doing it (`upgrade`, `upgrade
 * --rollback`), and a new password. Callers gate these behind their own
 * interactivity check — a prompt always tries to read a line, so it is only for
 * a caller that already knows a human is at the keyboard.
 */

import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';

import { CliError } from './errors';

const YES_PATTERN = /^y(es)?$/i;

/**
 * Whether a human is at the keyboard — both ends of the pipe have to be a
 * terminal, or `promptYesNo` would block a piped or service-launched run
 * forever. // Usage: if (isInteractiveTerminal()) await promptYesNo('Continue?')
 */
export function isInteractiveTerminal(): boolean {
  return Boolean(process.stdin.isTTY && process.stdout.isTTY);
}

/** Swallows what readline would echo. */
class SilentOutput extends Writable {
  override _write(_chunk: unknown, _encoding: string, done: () => void): void {
    done();
  }
}

export interface PasswordPromptStreams {
  readonly input: NodeJS.ReadableStream;
  readonly writePrompt: (text: string) => void;
}

/**
 * Ask for a new password twice without echoing it. The prompt goes to stderr, so
 * redirecting stdout does not hide the question.
 * // Usage: const password = await promptNewPassword();
 */
export async function promptNewPassword(
  streams: PasswordPromptStreams = {
    input: process.stdin,
    writePrompt: (text) => void process.stderr.write(text),
  }
): Promise<string> {
  // `terminal: true` puts the input in raw mode, so the terminal echoes nothing either.
  const rl = createInterface({
    input: streams.input,
    output: new SilentOutput(),
    terminal: true,
    historySize: 0,
  });
  const cancelled = new Promise<never>((_resolve, reject) => {
    // Ctrl-C and Ctrl-D: in raw mode neither reaches the process as a signal.
    const cancel = () => reject(new CliError('Cancelled. The password was not changed.'));
    rl.once('SIGINT', cancel);
    rl.once('close', cancel);
  });
  // The close below also rejects it, after the answer has been taken.
  cancelled.catch(() => undefined);
  const ask = async (label: string): Promise<string> => {
    streams.writePrompt(label);
    try {
      return await Promise.race([rl.question(''), cancelled]);
    } finally {
      // The Enter key was not echoed.
      streams.writePrompt('\n');
    }
  };
  try {
    const password = await ask('New password: ');
    if (password !== (await ask('Repeat the new password: '))) {
      throw new CliError('The two passwords differ. Nothing was changed.');
    }
    return password;
  } finally {
    rl.close();
  }
}

/**
 * Read a password from a pipe: all of stdin, less one line break at the end.
 * // Usage: pass show hub | mangostudio reset-password
 */
export async function readPasswordFromStdin(
  input: AsyncIterable<Uint8Array | string> = process.stdin
): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of input) chunks.push(Buffer.from(chunk as Uint8Array));
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
  } catch {
    throw new CliError('The password on stdin is not UTF-8 text. Nothing was changed.');
  }
  const password = text.replace(/\r?\n$/, '');
  if (!password) throw new CliError('No password on stdin. Nothing was changed.');
  if (/[\r\n]/.test(password)) {
    throw new CliError('Expected one line on stdin, the new password. Nothing was changed.');
  }
  return password;
}

/** Ask `question`, appending the `[y/N]` hint, and resolve true only for an explicit yes. // Usage: await promptYesNo('Continue?') */
export async function promptYesNo(question: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await rl.question(`${question} [y/N] `);
    return YES_PATTERN.test(answer.trim());
  } finally {
    rl.close();
  }
}
