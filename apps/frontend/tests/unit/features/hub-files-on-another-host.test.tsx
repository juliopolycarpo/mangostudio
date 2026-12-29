import { afterEach, describe, expect, it } from 'bun:test';

import type { McpMediaPart, Message } from '@mangostudio/shared/types';
import { render } from '@testing-library/react';

import { McpMediaPartBlock } from '@/features/chat/components/McpMediaPartBlock';
import { UserMessageBubble } from '@/features/chat/components/UserMessageBubble';
import { I18nProvider } from '@/hooks/use-i18n';

const API = 'https://api.example.com';

function addresses(container: HTMLElement): (string | null)[] {
  return [...container.querySelectorAll('img, a')].map(
    (element) => element.getAttribute('src') ?? element.getAttribute('href')
  );
}

describe('files of a hub on another host than the page', () => {
  afterEach(() => {
    delete window.__MANGO_CONFIG__;
  });

  it('asks the hub for attachments and MCP media', () => {
    window.__MANGO_CONFIG__ = { apiUrl: API };
    const attachment = (id: string, kind: string, mimeType: string) => ({
      id,
      kind,
      mimeType,
      originalName: id,
      url: `/uploads/${id}`,
      size: 1,
    });
    const message = {
      id: 'message-1',
      role: 'user',
      text: 'look',
      timestamp: 1,
      referenceImage: '/uploads/reference.png',
      attachments: [
        attachment('photo.png', 'image', 'image/png'),
        attachment('notes.pdf', 'file', 'application/pdf'),
      ],
    } as unknown as Message;
    const media = {
      type: 'mcp_media',
      kind: 'image',
      url: '/images/chart.png',
      mimeType: 'image/png',
      serverSlug: 'charts',
      toolName: 'draw',
    } as unknown as McpMediaPart;

    const { container } = render(
      <I18nProvider>
        <UserMessageBubble msg={message} isImageTurn={false} />
        <McpMediaPartBlock part={media} />
      </I18nProvider>
    );

    const found = addresses(container);
    for (const path of [
      '/uploads/reference.png',
      '/uploads/photo.png',
      '/uploads/notes.pdf',
      '/images/chart.png',
    ]) {
      expect(found).toContain(`${API}${path}`);
    }
    expect(found.filter((address) => address?.startsWith('/'))).toEqual([]);
  });
});
