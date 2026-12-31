import { describe, expect, it } from 'bun:test';

import { getChatRoute } from '../../support/harness/get-chat-route';

describe('getChatRoute', () => {
  it('puts the chat id in the query of a chat route', async () => {
    const app = { handle: (request: Request) => Promise.resolve(new Response(request.url)) };

    const response = await getChatRoute(app, '/git/state', 'chat 1');

    expect(await response.text()).toBe('http://localhost/git/state?chatId=chat+1');
  });
});
