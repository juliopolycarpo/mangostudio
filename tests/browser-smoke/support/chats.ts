import { tmpdir } from 'node:os';

import { expect, type Page } from '@playwright/test';

interface BoundChatOptions {
  /** Defaults to the system's temporary directory, which is no Git repository. */
  readonly workdir?: string;
  /** One user message to store, so the chat has a turn to draw. */
  readonly text?: string;
}

/**
 * Creates a chat bound to a working directory, over HTTP, and returns its id.
 * The binding is what keeps the folder picker from opening over the page, and
 * what makes the shell ask Git about the chat.
 *
 * @example
 * const chatId = await createBoundChat(page, `Diff ${Date.now()}`, { workdir: repo });
 */
export async function createBoundChat(
  page: Page,
  title: string,
  { workdir = tmpdir(), text }: BoundChatOptions = {}
): Promise<string> {
  const created = await page.request.post('/api/chats', { data: { title } });
  expect(created.ok(), `expected chat create: 2xx | received: ${created.status()}`).toBe(true);
  const { id } = (await created.json()) as { id: string };
  const bound = await page.request.put(`/api/chats/${id}`, { data: { workdir } });
  expect(bound.ok(), `expected workdir bind: 2xx | received: ${bound.status()}`).toBe(true);
  if (text === undefined) return id;
  const stored = await page.request.post('/api/messages', {
    data: {
      id: `${id}-message`,
      chatId: id,
      role: 'user',
      text,
      timestamp: Date.now(),
      interactionMode: 'agent',
    },
  });
  expect(stored.ok(), `expected message stored: 2xx | received: ${stored.status()}`).toBe(true);
  return id;
}
