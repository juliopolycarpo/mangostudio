import { describe, expect, it } from 'bun:test';
import { PassThrough } from 'node:stream';

import { promptNewPassword, readPasswordFromStdin } from '../../../src/cli/prompt';

/** A person at a keyboard: types the next line whenever the prompt asks for one. */
class ScriptedTypist {
  readonly input = new PassThrough();
  shown = '';

  constructor(private readonly keys: string[]) {}

  readonly writePrompt = (text: string): void => {
    this.shown += text;
    if (!text.endsWith(': ')) return;
    const next = this.keys.shift();
    if (next !== undefined) setTimeout(() => this.input.write(next), 0);
  };
}

describe('promptNewPassword', () => {
  it('returns the password typed twice and shows only the questions', async () => {
    const typist = new ScriptedTypist(['s3cret pässword\r', 's3cret pässword\r']);

    expect(await promptNewPassword(typist)).toBe('s3cret pässword');
    expect(typist.shown).toBe('New password: \nRepeat the new password: \n');
  });

  it('applies a backspace', async () => {
    const typist = new ScriptedTypist(['abcx\x7fd\r', 'abcd\r']);

    expect(await promptNewPassword(typist)).toBe('abcd');
  });

  it('refuses two different answers without repeating them', async () => {
    const typist = new ScriptedTypist(['first-answer\r', 'second-answer\r']);

    await expect(promptNewPassword(typist)).rejects.toThrow(
      'The two passwords differ. Nothing was changed.'
    );
  });

  it.each([
    ['Ctrl-C', 'half\x03'],
    ['Ctrl-D', '\x04'],
  ])('stops on %s', async (_key, typed) => {
    await expect(promptNewPassword(new ScriptedTypist([typed]))).rejects.toThrow(
      'Cancelled. The password was not changed.'
    );
  });
});

describe('readPasswordFromStdin', () => {
  // eslint-disable-next-line @typescript-eslint/require-await -- stands in for a pipe.
  async function* piped(...chunks: (string | Uint8Array)[]) {
    for (const chunk of chunks) yield Buffer.from(chunk as string);
  }

  it.each([
    ['a line', 'a password\n', 'a password'],
    ['a Windows line', 'a password\r\n', 'a password'],
    ['no line break', 'a password', 'a password'],
    ['spaces, which belong to it', '  a password \n', '  a password '],
    ['a byte order mark', '\uFEFFa password\n', 'a password'],
  ])('reads %s', async (_name, text, expected) => {
    expect(await readPasswordFromStdin(piped(text))).toBe(expected);
  });

  it('joins a character split between two chunks', async () => {
    const bytes = Buffer.from('senhá-longa');
    expect(await readPasswordFromStdin(piped(bytes.subarray(0, 5), bytes.subarray(5)))).toBe(
      'senhá-longa'
    );
  });

  it.each([
    ['nothing', '', 'No password on stdin.'],
    ['two lines', 'one\ntwo\n', 'Expected one line on stdin'],
    ['bytes that are not UTF-8', new Uint8Array([0xff, 0xfe, 0x61]), 'not UTF-8'],
  ])('refuses %s', async (_name, content, message) => {
    await expect(readPasswordFromStdin(piped(content))).rejects.toThrow(message);
  });
});
