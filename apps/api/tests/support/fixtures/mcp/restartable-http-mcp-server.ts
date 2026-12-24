/**
 * `RestartableHttpMcpServer`: a named fake Streamable HTTP MCP server that can
 * forget its sessions, as a real one does when its process restarts. Every tool
 * call it runs is recorded, so a test can prove a call was not repeated.
 */

/** How the fake answers a request that names a session it does not know. */
export type UnknownSessionAnswer = 'not-found' | 'bad-request-null-id' | 'bad-request-foreign-id';

interface JsonRpcRequest {
  readonly id?: number | string;
  readonly method: string;
  readonly params?: { readonly protocolVersion?: string; readonly name?: string };
}

export class RestartableHttpMcpServer {
  readonly #server: ReturnType<typeof Bun.serve>;
  #sessions = new Set<string>();
  #tools: readonly string[] = ['before-restart'];
  #crashOnNextCall = false;
  /** Names of the tools that ran, in order. */
  readonly executed: string[] = [];
  initializeCount = 0;

  constructor(private readonly unknownSession: UnknownSessionAnswer) {
    this.#server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: (request) => this.#answer(request),
    });
  }

  get url(): string {
    return `http://127.0.0.1:${this.#server.port}/mcp`;
  }

  /** Forgets every session and offers `tools` from now on. */
  restart(tools: readonly string[]): void {
    this.#sessions = new Set();
    this.#tools = tools;
  }

  /** The next tool call runs, then the server dies before it replies. */
  crashDuringNextCall(): void {
    this.#crashOnNextCall = true;
  }

  async stop(): Promise<void> {
    await this.#server.stop(true);
  }

  async #answer(request: Request): Promise<Response> {
    if (request.method === 'DELETE') return new Response(null, { status: 200 });
    if (request.method !== 'POST') return new Response(null, { status: 405 });
    const message = (await request.json()) as JsonRpcRequest;
    if (message.method === 'initialize') return this.#initialize(message);
    if (!this.#sessions.has(request.headers.get('mcp-session-id') ?? '')) {
      return this.#refuseUnknownSession();
    }
    if (message.id === undefined) return new Response(null, { status: 202 });
    if (message.method === 'tools/list') {
      const tools = this.#tools.map((name) => ({ name, inputSchema: { type: 'object' } }));
      return Response.json({ jsonrpc: '2.0', id: message.id, result: { tools } });
    }
    this.executed.push(message.params?.name ?? '');
    if (this.#crashOnNextCall) {
      void this.#server.stop(true);
      return await new Promise<never>(() => undefined);
    }
    return Response.json({
      jsonrpc: '2.0',
      id: message.id,
      result: { content: [{ type: 'text', text: 'done' }] },
    });
  }

  #initialize(message: JsonRpcRequest): Response {
    this.initializeCount += 1;
    const session = crypto.randomUUID();
    this.#sessions.add(session);
    return Response.json(
      {
        jsonrpc: '2.0',
        id: message.id,
        result: {
          protocolVersion: message.params?.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: 'restartable', version: '1.0.0' },
        },
      },
      { headers: { 'mcp-session-id': session } }
    );
  }

  #refuseUnknownSession(): Response {
    if (this.unknownSession === 'not-found') return new Response('Not Found', { status: 404 });
    const id = this.unknownSession === 'bad-request-null-id' ? null : 'server-error';
    const error = { code: -32000, message: 'Bad Request: No valid session ID provided' };
    return Response.json({ jsonrpc: '2.0', id, error }, { status: 400 });
  }
}
