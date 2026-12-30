/**
 * Puts text on the clipboard; rejects when the browser refuses. The clipboard
 * API is missing on a page served over plain HTTP from another machine, where
 * the older copy command still works during a click or key press.
 *
 * @example
 * await writeClipboardText('mango');
 */
export async function writeClipboardText(text: string): Promise<void> {
  // eslint-disable-next-line no-restricted-properties -- the one place that handles its absence.
  const clipboard = navigator.clipboard as Clipboard | undefined;
  if (clipboard) return clipboard.writeText(text);

  const handleCopy = (event: ClipboardEvent) => {
    event.clipboardData?.setData('text/plain', text);
    event.preventDefault();
    // A terminal or editor on the page would replace it with its own selection.
    event.stopImmediatePropagation();
  };
  document.addEventListener('copy', handleCopy, { capture: true });
  try {
    if (!document.execCommand('copy')) throw new Error('The browser refused to copy.');
  } finally {
    document.removeEventListener('copy', handleCopy, { capture: true });
  }
}
