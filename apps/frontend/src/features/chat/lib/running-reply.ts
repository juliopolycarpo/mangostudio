import type { MessagesCache } from '../transcript-pages';

/**
 * The id of the reply this transcript shows as still being written, or null.
 *
 * This is what "the chat is answering" means everywhere: the stored row says so
 * from the moment the hub accepts a turn until it settles, whichever page, tab
 * or device started it. Usually the newest reply; a retried tool call reopens an
 * older one.
 *
 * @example
 * selectRunningReplyId(cache); // => 'message-42' while it is written
 */
export function selectRunningReplyId(transcript: MessagesCache): string | null {
  // `pages[0]` is the newest page, and rows inside a page are oldest first.
  for (const page of transcript.pages) {
    for (let index = page.messages.length - 1; index >= 0; index--) {
      if (page.messages[index].isGenerating) return page.messages[index].id;
    }
  }
  return null;
}
