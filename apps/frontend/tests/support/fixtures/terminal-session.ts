import type { TerminalSession } from '@mangostudio/shared/terminal';

/** A running bash session of chat `chat-1` on environment `env-1`. */
export function terminalSession(overrides: Partial<TerminalSession> = {}): TerminalSession {
  return {
    id: 'term-1',
    environmentId: 'env-1',
    chatId: 'chat-1',
    title: 'Terminal 1',
    shell: 'bash',
    cwd: null,
    cols: 80,
    rows: 24,
    status: 'running',
    attached: false,
    createdAt: 1,
    lastActivityAt: 1,
    ...overrides,
  };
}
