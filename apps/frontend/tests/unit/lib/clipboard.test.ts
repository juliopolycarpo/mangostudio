import { afterEach, describe, expect, it } from 'bun:test';

import { writeClipboardText } from '@/lib/clipboard';

import { removeClipboard, stubClipboard } from '../../support/harness/clipboard';

const originalExecCommand = Object.getOwnPropertyDescriptor(document, 'execCommand');
afterEach(() => {
  if (originalExecCommand) Object.defineProperty(document, 'execCommand', originalExecCommand);
  else Reflect.deleteProperty(document, 'execCommand');
});

/** The browser's copy command: fires `copy`, and gives the page's text to the clipboard. */
class FakeCopyCommand {
  readonly copied: string[] = [];
  constructor(private readonly allowed: boolean) {
    Object.defineProperty(document, 'execCommand', { configurable: true, value: this.run });
  }
  private readonly run = (command: string): boolean => {
    if (command !== 'copy' || !this.allowed) return false;
    const event = new Event('copy', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', {
      value: { setData: (_type: string, text: string) => this.copied.push(text) },
    });
    document.body.dispatchEvent(event);
    return true;
  };
}

describe('writeClipboardText', () => {
  it('uses the clipboard API where there is one', async () => {
    const written: string[] = [];
    stubClipboard((text) => {
      written.push(text);
      return Promise.resolve();
    });

    await writeClipboardText('mango');

    expect(written).toEqual(['mango']);
  });

  it('copies on a plain HTTP page, once per call', async () => {
    removeClipboard();
    const command = new FakeCopyCommand(true);

    await writeClipboardText('first');
    await writeClipboardText('second');

    expect(command.copied).toEqual(['first', 'second']);
  });

  it('rejects when the browser refuses the command', async () => {
    removeClipboard();
    new FakeCopyCommand(false);

    let refusal: unknown;
    await writeClipboardText('mango').catch((error: unknown) => (refusal = error));

    expect(String(refusal)).toContain('refused to copy');
  });
});
