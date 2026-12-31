import type { Chat } from '@mangostudio/shared/chat';

/** A chat with only the fields that listing and grouping read. */
export function sidebarChat(
  id: string,
  title: string,
  updatedAt: number,
  runner: Chat['runner'],
  workdir: string | null = null
): Chat {
  return { id, title, updatedAt, runner, workdir } as unknown as Chat;
}
