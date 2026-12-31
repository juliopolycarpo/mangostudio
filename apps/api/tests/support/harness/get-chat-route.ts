/** GETs `path` with the chat named in the `chatId` query parameter. */
export function getChatRoute(
  app: { handle(request: Request): Promise<Response> },
  path: string,
  chatId: string
): Promise<Response> {
  const url = new URL(`http://localhost${path}`);
  url.searchParams.set('chatId', chatId);
  return app.handle(new Request(url.toString()));
}
