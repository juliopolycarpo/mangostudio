/**
 * Unit tests for McpSettingsPage: list rendering, add/edit form behavior,
 * transport switching, test-connection results, and delete confirmation.
 */

import { describe, expect, it } from 'bun:test';

import { LOCAL_ENVIRONMENT_ID } from '@mangostudio/shared/environments';
import { en, ptBR } from '@mangostudio/shared/i18n';
import type { McpServer } from '@mangostudio/shared/mcp';
import userEvent from '@testing-library/user-event';

import { McpSettingsPage } from '../../../src/features/settings/mcp/components/McpSettingsPage';
import { fireEvent, screen, waitFor, within } from '../../support/harness/render';
import { renderWithRouter } from '../../support/harness/render-with-router';
import { chooseOption } from '../../support/harness/select';
import { installFetchScenario } from '../../support/mocks/create-fetch-scenario';

const STDIO_SERVER: McpServer = {
  id: 'srv-stdio',
  name: 'Everything',
  slug: 'everything',
  transport: 'stdio',
  environmentId: LOCAL_ENVIRONMENT_ID,
  command: 'bunx',
  args: ['@modelcontextprotocol/server-everything'],
  env: {},
  secretEnvNames: [],
  url: null,
  headerNames: [],
  enabled: true,
  timeoutMs: null,
  status: 'connected',
  createdAt: 1,
  updatedAt: 1,
  revision: '"1"',
};

const HTTP_SERVER: McpServer = {
  id: 'srv-http',
  name: 'Remote',
  slug: 'remote',
  transport: 'http',
  environmentId: LOCAL_ENVIRONMENT_ID,
  command: null,
  args: [],
  env: {},
  secretEnvNames: [],
  url: 'https://example.com/mcp',
  headerNames: ['Authorization'],
  enabled: true,
  timeoutMs: null,
  status: 'error',
  statusError: 'connect ECONNREFUSED',
  createdAt: 1,
  updatedAt: 1,
  revision: '"1"',
};

describe('McpSettingsPage', () => {
  const fetchScenario = installFetchScenario();

  it('shows the empty state with its own Add, and no header twin, when no servers exist', async () => {
    fetchScenario.respondWithJson('GET', '/api/mcp/servers', { body: { servers: [] } });

    await renderWithRouter(<McpSettingsPage />);

    expect(await screen.findByText(/no mcp servers yet/i)).toBeInTheDocument();
    const addButtons = screen.getAllByRole('button', { name: /add server/i });
    expect(addButtons).toHaveLength(1);
    expect(addButtons[0]).toHaveClass('bg-control');
  });

  it('draws the header Add as a secondary button once servers exist', async () => {
    fetchScenario.respondWithJson('GET', '/api/mcp/servers', {
      body: { servers: [STDIO_SERVER] },
    });

    await renderWithRouter(<McpSettingsPage />);

    await screen.findByText('Everything');
    expect(screen.getByRole('button', { name: /add server/i })).toHaveClass('bg-control');
  });

  it('shows error state with retry button', async () => {
    fetchScenario.respondWithJson('GET', '/api/mcp/servers', {
      status: 500,
      body: { error: 'boom' },
    });

    await renderWithRouter(<McpSettingsPage />);

    expect(await screen.findByText(/retry/i)).toBeInTheDocument();
  });

  it('renders server cards with transport chip and status badge', async () => {
    fetchScenario.respondWithJson('GET', '/api/mcp/servers', {
      body: { servers: [STDIO_SERVER, HTTP_SERVER] },
    });

    await renderWithRouter(<McpSettingsPage />);

    expect(await screen.findByText('Everything')).toBeInTheDocument();
    expect(screen.getByText('Remote')).toBeInTheDocument();
    expect(screen.getByText('stdio')).toBeInTheDocument();
    expect(screen.getByText('HTTP')).toBeInTheDocument();
    expect(screen.getByText('Connected')).toBeInTheDocument();
    expect(screen.getByText('Error')).toBeInTheDocument();
  });

  it('gives only the status badge a dot, and tells connecting apart from disconnected', async () => {
    fetchScenario.respondWithJson('GET', '/api/mcp/servers', {
      body: {
        servers: [
          { ...STDIO_SERVER, id: 'srv-connecting', name: 'Booting', status: 'connecting' },
          { ...HTTP_SERVER, id: 'srv-off', name: 'Idle', status: 'disconnected' },
        ],
      },
    });

    await renderWithRouter(<McpSettingsPage />);

    await screen.findByText('Booting');
    const connecting = screen.getByText('Connecting');
    const disconnected = screen.getByText('Disconnected');

    expect(connecting.querySelector('[data-tone]')).not.toBeNull();
    expect(disconnected.querySelector('[data-tone]')).not.toBeNull();
    // Same grey as metadata would be indistinguishable; `connecting` is `info`.
    expect(connecting).toHaveClass('bg-info-subtle');
    expect(disconnected).not.toHaveClass('bg-info-subtle');
    // Transport and environment stay plain metadata badges.
    expect(screen.getByText('stdio').querySelector('[data-tone]')).toBeNull();
    expect(screen.getByText('HTTP').querySelector('[data-tone]')).toBeNull();
  });

  it('keeps Test with the row actions and the tool disclosure beside the command', async () => {
    const user = userEvent.setup();
    fetchScenario.respondWithJson('GET', '/api/mcp/servers', {
      body: { servers: [STDIO_SERVER] },
    });

    await renderWithRouter(<McpSettingsPage />);

    await screen.findByText('Everything');
    const testButton = screen.getByRole('button', { name: /^test$/i });
    expect(testButton.parentElement).toContainElement(
      screen.getByRole('button', { name: /more actions for everything/i })
    );

    const showTools = screen.getByRole('button', { name: /show tools/i });
    expect(showTools).toHaveAttribute('aria-expanded', 'false');
    await user.click(showTools);
    expect(screen.getByRole('button', { name: /hide tools/i })).toHaveAttribute(
      'aria-expanded',
      'true'
    );
  });

  it('opens the add form, validates required fields with i18n messages, and shows the stdio trust warning', async () => {
    const user = userEvent.setup();
    fetchScenario.respondWithJson('GET', '/api/mcp/servers', { body: { servers: [] } });

    await renderWithRouter(<McpSettingsPage />);

    await user.click(await screen.findByRole('button', { name: /add server/i }));

    expect(screen.getByText(/runs as a local process/i)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /^save$/i }));

    expect(screen.getByText('Name is required')).toBeInTheDocument();
    expect(screen.getByText('Slug is required')).toBeInTheDocument();
    expect(screen.getByText('Command is required')).toBeInTheDocument();
  });

  it('switches transport fields in the form', async () => {
    const user = userEvent.setup();
    fetchScenario.respondWithJson('GET', '/api/mcp/servers', { body: { servers: [] } });

    await renderWithRouter(<McpSettingsPage />);

    await user.click(await screen.findByRole('button', { name: /add server/i }));

    expect(screen.getByLabelText('Command')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'HTTP' }));

    expect(screen.queryByLabelText('Command')).not.toBeInTheDocument();
    expect(screen.getByLabelText('URL')).toBeInTheDocument();
    expect(screen.getByText(/write-only/i)).toBeInTheDocument();
  });

  it('fills the slug from the name until one is typed', async () => {
    const user = userEvent.setup();
    fetchScenario.respondWithJson('GET', '/api/mcp/servers', { body: { servers: [] } });
    await renderWithRouter(<McpSettingsPage />);
    await user.click(await screen.findByRole('button', { name: /add server/i }));

    await user.type(screen.getByLabelText('Name'), 'My Server');
    expect(screen.getByLabelText('Slug')).toHaveValue('my-server');

    await user.clear(screen.getByLabelText('Slug'));
    await user.type(screen.getByLabelText('Slug'), 'mine');
    await user.type(screen.getByLabelText('Name'), ' two');
    expect(screen.getByLabelText('Slug')).toHaveValue('mine');
  });

  it('submits a new stdio server via POST', async () => {
    const user = userEvent.setup();
    fetchScenario.respondWithJson('GET', '/api/mcp/servers', { body: { servers: [] } });
    fetchScenario.respondWithJson('POST', '/api/mcp/servers', { status: 201, body: STDIO_SERVER });

    await renderWithRouter(<McpSettingsPage />);

    await user.click(await screen.findByRole('button', { name: /add server/i }));
    await user.type(screen.getByLabelText('Name'), 'Everything');
    expect(screen.getByLabelText('Slug')).toHaveValue('everything');
    await user.type(screen.getByLabelText('Command'), 'bunx server');
    await user.click(screen.getByRole('button', { name: /^save$/i }));

    await waitFor(() => {
      const postCalls = fetchScenario.fetchMock.mock.calls.filter((call: unknown[]) => {
        const input = call[0];
        const init = call[1] as RequestInit | undefined;
        const method = input instanceof Request ? input.method : init?.method;
        const url = input instanceof Request ? input.url : String(input);
        return (
          method === 'POST' && new URL(url, 'http://localhost').pathname === '/api/mcp/servers'
        );
      });
      expect(postCalls.length).toBe(1);
    });
  });

  it('gathers Edit, the rename pair and Delete in one overflow menu, Delete last', async () => {
    const user = userEvent.setup();
    fetchScenario.respondWithJson('GET', '/api/mcp/servers', {
      body: { servers: [STDIO_SERVER] },
    });

    await renderWithRouter(<McpSettingsPage />);

    await screen.findByText('Everything');
    // No loose Edit or Delete button beside the menu.
    expect(screen.queryByRole('button', { name: /^edit$/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /delete server/i })).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /more actions for everything/i }));
    const items = screen.getAllByRole('menuitem').map((item) => item.textContent);
    expect(items[0]).toBe('Edit');
    expect(items.at(-1)).toBe('Delete server');
  });

  it('shows masked stored headers when editing an http server', async () => {
    const user = userEvent.setup();
    fetchScenario.respondWithJson('GET', '/api/mcp/servers', {
      body: { servers: [HTTP_SERVER] },
    });

    await renderWithRouter(<McpSettingsPage />);

    await screen.findByText('Remote');
    await user.click(screen.getByRole('button', { name: /more actions for remote/i }));
    await user.click(screen.getByRole('menuitem', { name: /^edit$/i }));

    expect(screen.getByText('Authorization')).toBeInTheDocument();
    expect(screen.getByText('value saved')).toBeInTheDocument();
    // The stored value itself never appears in an input.
    expect(screen.queryByDisplayValue(/bearer/i)).not.toBeInTheDocument();
  });

  it('keeps the edits when the hub refuses them, and saves them over the newer version', async () => {
    const user = userEvent.setup();
    const theirs = { ...STDIO_SERVER, command: 'node', revision: '"2"' };
    const url = '/api/mcp/servers/srv-stdio';
    fetchScenario.respondWithJson('GET', '/api/mcp/servers', {
      body: { servers: [STDIO_SERVER] },
    });
    await renderWithRouter(<McpSettingsPage />);
    await screen.findByText('Everything');
    await user.click(screen.getByRole('button', { name: /more actions for everything/i }));
    await user.click(screen.getByRole('menuitem', { name: /^edit$/i }));
    const name = screen.getByDisplayValue('Everything');
    await user.clear(name);
    await user.type(name, 'Mine');
    fetchScenario.respondWithJson('GET', '/api/mcp/servers', { body: { servers: [theirs] } });
    fetchScenario.respondWithJson('PUT', url, {
      status: 409,
      body: { error: 'The MCP server changed.', code: 'CONFLICT' },
    });
    await user.click(screen.getByRole('button', { name: /^save/i }));

    await user.click(await screen.findByRole('button', { name: 'Keep my edits' }));
    expect(name).toHaveValue('Mine');
    expect(screen.getByDisplayValue('node')).toBeInTheDocument();
    expect(screen.queryByText('The MCP server changed.')).not.toBeInTheDocument();
    fetchScenario.respondWithJson('PUT', url, { body: { ...theirs, name: 'Mine' } });
    await user.click(screen.getByRole('button', { name: /^save/i }));

    const puts = () =>
      fetchScenario.fetchMock.mock.calls.filter(([, init]) => init?.method === 'PUT');
    await waitFor(() => expect(puts()).toHaveLength(2));
    expect(puts().map(([, init]) => new Headers(init?.headers).get('if-match'))).toEqual([
      '"1"',
      '"2"',
    ]);
    expect(JSON.parse(puts()[1]?.[1]?.body as string)).toMatchObject({
      name: 'Mine',
      command: 'node',
    });
  });

  it('runs an explicit connection test and renders the tool count inline', async () => {
    const user = userEvent.setup();
    fetchScenario.respondWithJson('GET', '/api/mcp/servers', {
      body: { servers: [STDIO_SERVER] },
    });
    fetchScenario.respondWithJson('GET', '/api/settings/tools', { body: { tools: [] } });
    fetchScenario.respondWithJson('POST', '/api/mcp/servers/srv-stdio/test', {
      body: {
        ok: true,
        status: 'connected',
        tools: [
          { name: 'echo', description: '', inputSchema: {}, enabled: true },
          { name: 'add', description: '', inputSchema: {}, enabled: true },
        ],
      },
    });

    await renderWithRouter(<McpSettingsPage />);

    await screen.findByText('Everything');
    await user.click(screen.getByRole('button', { name: /^test$/i }));

    expect(await screen.findByText(/2 tools available/i)).toBeInTheDocument();
  });

  /** How often the page asked for `path`, which for a tool list starts the server. */
  function requestsTo(method: string, path: string): number {
    return fetchScenario.fetchMock.mock.calls.filter(([input, init]) => {
      const url = input instanceof Request ? input.url : String(input);
      const used = (input instanceof Request ? input.method : init?.method) ?? 'GET';
      return used === method && new URL(url, 'http://localhost').pathname === path;
    }).length;
  }

  it('connects an added server once and shows why it failed, without a reload', async () => {
    const user = userEvent.setup();
    const failed = { ...STDIO_SERVER, status: 'error' as const, statusError: 'no such command' };
    fetchScenario.respondWithJson('GET', '/api/mcp/servers', { body: { servers: [] } });
    fetchScenario.respondWithJson('GET', '/api/settings/tools', { body: { tools: [] } });
    await renderWithRouter(<McpSettingsPage />);
    await user.click(await screen.findByRole('button', { name: /add server/i }));
    await user.type(screen.getByLabelText('Name'), 'Everything');
    await user.type(screen.getByLabelText('Slug'), 'everything');
    await user.type(screen.getByLabelText('Command'), 'bunx');
    fetchScenario
      .respondWithJson('POST', '/api/mcp/servers', { status: 201, body: STDIO_SERVER })
      .respondWithJson('GET', '/api/mcp/servers', { body: { servers: [failed] } })
      .respondWithJson('GET', '/api/mcp/servers/srv-stdio/tools', {
        status: 502,
        body: { error: 'no such command', code: 'PROVIDER_ERROR' },
      });
    await user.click(screen.getByRole('button', { name: /^save$/i }));

    expect(await screen.findByText('no such command')).toBeInTheDocument();
    await waitFor(() => expect(requestsTo('GET', '/api/mcp/servers')).toBeGreaterThanOrEqual(3));
    expect(requestsTo('GET', '/api/mcp/servers/srv-stdio/tools')).toBe(1);
  });

  it('connects a server that is switched on, and not one that is switched off', async () => {
    const user = userEvent.setup();
    const off = { ...STDIO_SERVER, enabled: false, status: 'disconnected' as const };
    fetchScenario
      .respondWithJson('GET', '/api/mcp/servers', { body: { servers: [STDIO_SERVER] } })
      .respondWithJson('GET', '/api/settings/tools', { body: { tools: [] } })
      .respondWithJson('GET', '/api/mcp/servers/srv-stdio/tools', { body: { tools: [] } })
      .respondWithJson('PUT', '/api/mcp/servers/srv-stdio', { body: off });
    await renderWithRouter(<McpSettingsPage />);
    const toggle = await screen.findByRole('switch');
    fetchScenario.respondWithJson('GET', '/api/mcp/servers', { body: { servers: [off] } });
    await user.click(toggle);
    await waitFor(() => expect(screen.getByRole('switch')).not.toBeChecked());
    expect(requestsTo('GET', '/api/mcp/servers/srv-stdio/tools')).toBe(0);

    fetchScenario
      .respondWithJson('PUT', '/api/mcp/servers/srv-stdio', { body: STDIO_SERVER })
      .respondWithJson('GET', '/api/mcp/servers', { body: { servers: [STDIO_SERVER] } });
    await waitFor(() => expect(screen.getByRole('switch')).toBeEnabled());
    await user.click(screen.getByRole('switch'));
    await waitFor(() => expect(requestsTo('GET', '/api/mcp/servers/srv-stdio/tools')).toBe(1));
  });

  it('drops the answer of a test once the server was edited', async () => {
    const user = userEvent.setup();
    const edited = { ...STDIO_SERVER, updatedAt: 2, revision: '"2"' };
    fetchScenario
      .respondWithJson('GET', '/api/mcp/servers', { body: { servers: [STDIO_SERVER] } })
      .respondWithJson('GET', '/api/settings/tools', { body: { tools: [] } })
      .respondWithJson('GET', '/api/mcp/servers/srv-stdio/tools', { body: { tools: [] } })
      .respondWithJson('POST', '/api/mcp/servers/srv-stdio/test', {
        body: { ok: false, status: 'error', error: 'old command is missing' },
      })
      .respondWithJson('PUT', '/api/mcp/servers/srv-stdio', { body: edited });
    await renderWithRouter(<McpSettingsPage />);
    await user.click(await screen.findByRole('button', { name: /^test$/i }));
    await screen.findByText('old command is missing');

    fetchScenario.respondWithJson('GET', '/api/mcp/servers', { body: { servers: [edited] } });
    await user.click(screen.getByRole('button', { name: /^edit$/i }));
    await user.click(await screen.findByRole('button', { name: /^save$/i }));

    await waitFor(() => expect(screen.queryByText('old command is missing')).toBeNull());
  });

  it('writes the cause of an error status on the card instead of only in a tooltip', async () => {
    fetchScenario.respondWithJson('GET', '/api/mcp/servers', {
      body: { servers: [HTTP_SERVER] },
    });

    await renderWithRouter(<McpSettingsPage />);

    expect(await screen.findByText('connect ECONNREFUSED')).toBeInTheDocument();
    // Stored state rather than an answer the user just asked for: not announced.
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    // The failure says which server and what to do, and offers the way to do it.
    expect(screen.getByText('Could not connect to “Remote”')).toBeInTheDocument();
    expect(screen.getByText(/check its address and credentials/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^edit$/i })).toBeInTheDocument();
  });

  it('replaces the stored cause with the answer of a new test, never showing both', async () => {
    const user = userEvent.setup();
    fetchScenario.respondWithJson('GET', '/api/mcp/servers', {
      body: { servers: [HTTP_SERVER] },
    });
    fetchScenario.respondWithJson('POST', '/api/mcp/servers/srv-http/test', {
      body: { ok: false, status: 'error', error: 'Handshake timed out' },
    });

    await renderWithRouter(<McpSettingsPage />);

    await screen.findByText('connect ECONNREFUSED');
    await user.click(screen.getByRole('button', { name: /^test$/i }));

    expect(await screen.findByText('Handshake timed out')).toBeInTheDocument();
    expect(screen.queryByText('connect ECONNREFUSED')).not.toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('Handshake timed out');
  });

  it('blames the command, not the address, when a stdio server does not start', async () => {
    fetchScenario
      .respondWithJson('GET', '/api/mcp/servers', { body: { servers: [STDIO_SERVER] } })
      .respondWithJson('POST', '/api/mcp/servers/srv-stdio/test', {
        body: { ok: false, status: 'error', error: 'No such file or directory (os error 2)' },
      });
    await renderWithRouter(<McpSettingsPage />);

    await userEvent.click(await screen.findByRole('button', { name: /^test$/i }));

    const note = await screen.findByRole('status');
    expect(note).toHaveTextContent(en.settings.mcp.testFailedCommandHint);
    expect(note).not.toHaveTextContent(en.settings.mcp.testFailedHint);
  });

  // The whole text is one program name, so an example with an argument cannot start.
  it.each([en, ptBR])(
    'suggests a command with no arguments, and says where they go',
    ({ settings }) => {
      const [, ...command] = settings.mcp.commandPlaceholder.split(' ');
      expect(command).toEqual(['bunx']);
      expect(settings.mcp.argPlaceholder).toContain('@modelcontextprotocol/server-everything');
    }
  );

  it('describes the command field to a screen reader', async () => {
    fetchScenario.respondWithJson('GET', '/api/mcp/servers', { body: { servers: [] } });
    await renderWithRouter(<McpSettingsPage />);
    await userEvent.click(await screen.findByRole('button', { name: en.settings.mcp.addServer }));

    expect(
      screen.getByRole('textbox', { name: en.settings.mcp.commandLabel })
    ).toHaveAccessibleDescription(en.settings.mcp.commandHint);
  });

  it('deletes a server after confirmation', async () => {
    const user = userEvent.setup();
    fetchScenario.respondWithJson('GET', '/api/mcp/servers', {
      body: { servers: [STDIO_SERVER] },
    });
    fetchScenario.respondWithJson('DELETE', '/api/mcp/servers/srv-stdio', {
      body: { ok: true },
    });

    await renderWithRouter(<McpSettingsPage />);

    await screen.findByText('Everything');
    await user.click(screen.getByRole('button', { name: /more actions for everything/i }));
    await user.click(screen.getByRole('menuitem', { name: /delete server/i }));
    // Confirm inside the dialog (its confirm button carries the same label).
    const dialogButtons = screen.getAllByRole('button', { name: /delete server/i });
    await user.click(dialogButtons[dialogButtons.length - 1]);

    await waitFor(() => {
      const deleteCalls = fetchScenario.fetchMock.mock.calls.filter((call: unknown[]) => {
        const input = call[0];
        const init = call[1] as RequestInit | undefined;
        const method = input instanceof Request ? input.method : init?.method;
        const url = input instanceof Request ? input.url : String(input);
        return (
          method === 'DELETE' &&
          new URL(url, 'http://localhost').pathname === '/api/mcp/servers/srv-stdio'
        );
      });
      expect(deleteCalls.length).toBe(1);
    });
  });

  it('previews a stable export for all selected servers', async () => {
    const user = userEvent.setup();
    fetchScenario.respondWithJson('GET', '/api/mcp/servers', {
      body: { servers: [STDIO_SERVER] },
    });
    fetchScenario.respondWithJson('POST', '/api/mcp/servers/portability/export', {
      body: {
        filename: 'mangostudio-mcp-v1.json',
        content: '{\n  "version": 1\n}\n',
        serverCount: 1,
      },
    });

    await renderWithRouter(<McpSettingsPage />);

    await screen.findByText('Everything');
    await user.click(screen.getByRole('button', { name: /^export$/i }));
    expect(screen.getByText('1 selected')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /preview export/i }));

    expect(await screen.findByDisplayValue(/"version": 1/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /download json/i })).toBeInTheDocument();
  });

  it('reviews a conflict, supplies an unresolved secret, and shows the apply summary', async () => {
    const user = userEvent.setup();
    fetchScenario.respondWithJson('GET', '/api/mcp/servers', {
      body: { servers: [HTTP_SERVER] },
    });
    fetchScenario.respondWithJson('POST', '/api/mcp/servers/portability/import/preview', {
      body: {
        previewToken: 'a'.repeat(64),
        entries: [
          {
            key: 'remote',
            name: 'Remote',
            slug: 'remote',
            transport: 'http',
            environmentId: LOCAL_ENVIRONMENT_ID,
            url: 'https://new.example.com/mcp',
            fingerprint: 'b'.repeat(64),
            status: 'ready',
            conflicts: [
              {
                serverId: 'srv-http',
                name: 'Remote',
                slug: 'remote',
                keys: ['slug', 'name'],
                exact: false,
                removedSecretEnvNames: [],
                removedHeaderNames: [],
              },
            ],
            allowedDecisions: ['skip', 'replace', 'copy'],
            suggestedDecision: 'skip',
            copyName: 'Remote copy',
            copySlug: 'remote-copy',
            secretReferences: [
              { kind: 'header', name: 'Authorization', source: 'reference', required: true },
            ],
          },
        ],
      },
    });
    fetchScenario.respondWithJson('POST', '/api/mcp/servers/portability/import/apply', {
      body: {
        added: 0,
        replaced: 1,
        copied: 0,
        skipped: 0,
        invalid: 0,
        results: [{ key: 'remote', decision: 'replace', serverId: 'srv-new' }],
      },
    });

    await renderWithRouter(<McpSettingsPage />);

    await screen.findByText('Remote');
    await user.click(screen.getByRole('button', { name: /^import$/i }));
    await user.click(screen.getByRole('button', { name: /paste json/i }));
    await user.type(screen.getByLabelText('JSON'), 'source text');
    await user.click(screen.getByRole('button', { name: /^preview$/i }));

    await chooseOption('Decision for Remote', 'Replace');
    expect(screen.getByRole('button', { name: /apply changes/i })).toBeDisabled();
    await user.type(screen.getByLabelText('Secret value for Authorization'), 'destination-token');
    expect(screen.getByRole('button', { name: /apply changes/i })).toBeEnabled();
    fetchScenario.respondWithJson('GET', '/api/mcp/servers', {
      body: { servers: [HTTP_SERVER] },
    });
    await user.click(screen.getByRole('button', { name: /apply changes/i }));

    expect(await screen.findByText('Import complete')).toBeInTheDocument();
    expect(screen.getByText('Replaced: 1')).toBeInTheDocument();
    expect(screen.queryByText('destination-token')).not.toBeInTheDocument();
  });

  it('disables replacement targets that cannot free the incoming slug', async () => {
    const user = userEvent.setup();
    fetchScenario.respondWithJson('GET', '/api/mcp/servers', {
      body: { servers: [HTTP_SERVER] },
    });
    fetchScenario.respondWithJson('POST', '/api/mcp/servers/portability/import/preview', {
      body: {
        previewToken: 'a'.repeat(64),
        entries: [
          {
            key: 'incoming',
            name: 'Incoming',
            slug: 'foo',
            transport: 'http',
            environmentId: LOCAL_ENVIRONMENT_ID,
            url: 'https://match.example.com/mcp',
            fingerprint: 'b'.repeat(64),
            status: 'ready',
            conflicts: [
              {
                serverId: 'srv-url-match',
                name: 'URL match',
                slug: 'bar',
                keys: ['url'],
                exact: false,
                removedSecretEnvNames: [],
                removedHeaderNames: [],
                replaceBlockedBySlug: { slug: 'foo', holderName: 'Foo owner' },
              },
              {
                serverId: 'srv-foo-owner',
                name: 'Foo owner',
                slug: 'foo',
                keys: ['slug'],
                exact: false,
                removedSecretEnvNames: [],
                removedHeaderNames: [],
              },
            ],
            allowedDecisions: ['skip', 'replace', 'copy'],
            suggestedDecision: 'skip',
            copyName: 'Incoming copy',
            copySlug: 'foo-copy',
            secretReferences: [],
          },
        ],
      },
    });

    await renderWithRouter(<McpSettingsPage />);

    await screen.findByText('Remote');
    await user.click(screen.getByRole('button', { name: /^import$/i }));
    await user.click(screen.getByRole('button', { name: /paste json/i }));
    await user.type(screen.getByLabelText('JSON'), 'source text');
    await user.click(screen.getByRole('button', { name: /^preview$/i }));
    await chooseOption('Decision for Incoming', 'Replace');

    const target = screen.getByRole('combobox', { name: 'Server to replace' });
    expect(target).toHaveTextContent('Foo owner (foo)');

    // The candidates and the reason one of them is blocked live in the panel
    // the trigger opens, not in the trigger.
    fireEvent.click(target);
    const candidates = within(screen.getByRole('listbox', { name: 'Server to replace' }));
    expect(
      candidates.getByRole('option', {
        name: /URL match \(bar\).*will not free slug "foo".*"Foo owner"/,
      })
    ).toBeDisabled();
    expect(
      candidates.getByText(
        'Replacing this server will not free slug "foo", which belongs to "Foo owner".'
      )
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /apply changes/i })).toBeEnabled();
  });

  it('lists per-server tools with toggles wired to the tool-settings API', async () => {
    const user = userEvent.setup();
    fetchScenario.respondWithJson('GET', '/api/mcp/servers', {
      body: { servers: [STDIO_SERVER] },
    });
    fetchScenario.respondWithJson('GET', '/api/mcp/servers/srv-stdio/tools', {
      body: {
        tools: [{ name: 'echo', description: 'Echoes input.', inputSchema: {}, enabled: true }],
      },
    });
    fetchScenario.respondWithJson('GET', '/api/settings/tools', {
      body: {
        tools: [
          {
            name: 'mcp__everything__echo',
            title: 'Everything: echo',
            description: 'Echoes input.',
            category: 'mcp',
            enabled: false,
            canDisable: true,
            parameters: {},
            parameterDescriptors: [],
          },
        ],
      },
    });
    fetchScenario.respondWithJson('PUT', '/api/settings/tools/mcp__everything__echo', {
      body: {
        name: 'mcp__everything__echo',
        title: 'Everything: echo',
        description: 'Echoes input.',
        category: 'mcp',
        enabled: true,
        canDisable: true,
        parameters: {},
        parameterDescriptors: [],
      },
    });

    await renderWithRouter(<McpSettingsPage />);

    await screen.findByText('Everything');
    await user.click(screen.getByRole('button', { name: /show tools/i }));

    expect(await screen.findByText('echo')).toBeInTheDocument();

    const toggle = screen.getByRole('switch', { name: 'echo' });
    expect(toggle).not.toBeChecked();
    await user.click(toggle);

    await waitFor(() => {
      const putCalls = fetchScenario.fetchMock.mock.calls.filter((call: unknown[]) => {
        const input = call[0];
        const init = call[1] as RequestInit | undefined;
        const method = input instanceof Request ? input.method : init?.method;
        const url = input instanceof Request ? input.url : String(input);
        return (
          method === 'PUT' &&
          new URL(url, 'http://localhost').pathname === '/api/settings/tools/mcp__everything__echo'
        );
      });
      expect(putCalls.length).toBe(1);
    });
  });

  it.each([[en.settings.mcp.addArgument], [en.settings.mcp.addVariable]])(
    'moves the focus to the field that "%s" adds',
    async (addLabel) => {
      fetchScenario.respondWithJson('GET', '/api/mcp/servers', { body: { servers: [] } });
      const user = userEvent.setup();
      await renderWithRouter(<McpSettingsPage />);
      await user.click(await screen.findByRole('button', { name: /add server/i }));
      const add = screen.getAllByRole('button', { name: addLabel })[0] as HTMLElement;
      const before = screen.getAllByRole('textbox');

      await user.click(add);
      await user.click(add);

      const added = screen.getAllByRole('textbox').filter((field) => !before.includes(field));
      // The first field of the newest row: an argument has one, a variable two.
      expect(added.length).toBeGreaterThan(1);
      expect(document.activeElement).toBe(added[added.length / 2] as HTMLElement);
    }
  );
});
