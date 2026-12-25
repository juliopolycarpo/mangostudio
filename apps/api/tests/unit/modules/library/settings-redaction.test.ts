import { describe, expect, it } from 'bun:test';

import { parseTomlDocument, stringifyTomlDocument } from '../../../../src/lib/toml';
import { redactSettingsDocument } from '../../../../src/modules/library/domain/settings-redaction';

describe('settings redaction', () => {
  it('keeps JavaScript Date values as ISO scalar fields', () => {
    expect(
      redactSettingsDocument(
        { updated_at: new Date('1979-05-27T07:32:00Z') },
        { homeDir: '/home/ada' }
      )
    ).toEqual([{ path: 'updated_at', presentation: 'value', value: '1979-05-27T07:32:00.000Z' }]);
  });

  it.each([
    ['1979-05-27T07:32:00Z', '1979-05-27T07:32:00.000Z'],
    ['1979-05-27T00:32:00-07:00', '1979-05-27T07:32:00.000Z'],
    ['1979-05-27T07:32:00.1Z', '1979-05-27T07:32:00.100Z'],
    ['1979-05-27T07:32:00.12Z', '1979-05-27T07:32:00.120Z'],
    ['1979-05-27T07:32:00.123456789Z', '1979-05-27T07:32:00.123Z'],
    ['1979-05-27T00:32:00.123456789-07:00', '1979-05-27T07:32:00.123Z'],
    ['1979-05-27T07:32:00', '1979-05-27T07:32:00.000'],
    ['1979-05-27T07:32:00.123456789', '1979-05-27T07:32:00.123'],
    ['1979-05-27', '1979-05-27'],
    ['07:32:00', '07:32:00.000'],
    ['07:32:00.123456789', '07:32:00.123'],
  ])('keeps TOML scalar %s visible as %s', (literal, displayed) => {
    const document = parseTomlDocument(`updated_at = ${literal}`);

    expect(redactSettingsDocument(document, { homeDir: '/home/ada' })).toEqual([
      { path: 'updated_at', presentation: 'value', value: displayed },
    ]);
    if (literal.includes('123456789')) {
      expect(stringifyTomlDocument(document)).toContain('.123456789');
    }
  });

  it('handles Temporal leaves in tables and arrays while redacting credential ancestors', () => {
    const document = parseTomlDocument(`
[settings]
dates = [1979-05-27, 07:32:00]
[token]
updated_at = 1979-05-27T07:32:00Z
`);

    expect(redactSettingsDocument(document, { homeDir: '/home/ada' })).toEqual([
      { path: 'settings.dates[0]', presentation: 'value', value: '1979-05-27' },
      { path: 'settings.dates[1]', presentation: 'value', value: '07:32:00.000' },
      { path: 'token.updated_at', presentation: 'redacted' },
    ]);
  });

  it('reports a nested TOML date as one scalar field, not a walked table', () => {
    const document = parseTomlDocument('[release]\ndate = 1979-05-27\n');

    expect(redactSettingsDocument(document, { homeDir: '/home/ada' })).toEqual([
      { path: 'release.date', presentation: 'value', value: '1979-05-27' },
    ]);
  });

  it('leaves date-shaped strings unchanged', () => {
    expect(
      redactSettingsDocument({ updated_at: '1979-05-27T07:32:00Z' }, { homeDir: '/home/ada' })
    ).toEqual([{ path: 'updated_at', presentation: 'value', value: '1979-05-27T07:32:00Z' }]);
  });

  it('marks the authInfo subtree as omitted instead of dropping it', () => {
    expect(
      redactSettingsDocument(
        {
          authInfo: {
            email: 'ada@example.com',
            userId: 'user-secret',
          },
          permissions: {
            allow: ['Read'],
          },
        },
        { homeDir: '/home/ada' }
      )
    ).toEqual([
      {
        path: 'authInfo',
        presentation: 'omitted',
      },
      {
        path: 'permissions.allow[0]',
        presentation: 'value',
        value: 'Read',
      },
    ]);
  });

  it('emits exactly one marker at the subtree root, however deep the subtree is', () => {
    const fields = redactSettingsDocument(
      {
        authInfo: {
          account: { email: 'ada@example.com', organizations: [{ id: 'org-1' }, { id: 'org-2' }] },
          tokens: { refresh: 'refresh-secret', access: 'access-secret' },
        },
      },
      { homeDir: '/home/ada' }
    );

    expect(fields).toEqual([{ path: 'authInfo', presentation: 'omitted' }]);
  });

  // The bound is the document's own key count, not one marker per document: a
  // `~/.claude.json`-shaped file repeats the same omitted keys once per project,
  // and collapsing those into a single marker would name the wrong project.
  it('emits one marker per occurrence of an omitted key, not one per document', () => {
    const fields = redactSettingsDocument(
      {
        projects: {
          '/home/ada/projects/mango': { sessionState: { id: 'a' }, allowedTools: ['Read'] },
          '/srv/checkouts/other': { sessionState: { id: 'b' } },
        },
      },
      { homeDir: '/home/ada' }
    );

    expect(fields).toEqual([
      { path: 'projects.~/projects/mango.sessionState', presentation: 'omitted' },
      {
        path: 'projects.~/projects/mango.allowedTools[0]',
        presentation: 'value',
        value: 'Read',
      },
      { path: 'projects./srv/checkouts/other.sessionState', presentation: 'omitted' },
    ]);
  });

  it('marks an omitted key inside an array element, once per element', () => {
    expect(
      redactSettingsDocument(
        { hooks: [{ command: 'lint', sessionState: { id: 'a' } }, { sessionState: { id: 'b' } }] },
        { homeDir: '/home/ada' }
      )
    ).toEqual([
      { path: 'hooks[0].command', presentation: 'value', value: 'lint' },
      { path: 'hooks[0].sessionState', presentation: 'omitted' },
      { path: 'hooks[1].sessionState', presentation: 'omitted' },
    ]);
  });

  it('relativizes the home directory in an omitted marker path', () => {
    expect(
      redactSettingsDocument(
        { '/home/ada/projects/mango': { sessionState: { id: 'session-id' } } },
        { homeDir: '/home/ada' }
      )
    ).toEqual([{ path: '~/projects/mango.sessionState', presentation: 'omitted' }]);
  });

  it('redacts every credential-shaped key without retaining its value', () => {
    const values = {
      apiKey: 'visible-api-key',
      token: 'visible-token',
      clientSecret: 'visible-secret',
      password: 'visible-password',
      signingKey: 'visible-signing-key',
    };

    expect(redactSettingsDocument(values, { homeDir: '/home/ada' })).toEqual(
      Object.keys(values).map((path) => ({
        path,
        presentation: 'redacted',
      }))
    );
  });

  it('redacts the tables that hold several keys, as the hub writes them to config.toml', () => {
    const document = {
      auth: { secret: 'auth-secret' },
      openai_api_keys: { main: 'sk-1' },
      gemini: { apiKeys: ['sk-2', 'sk-3'] },
      keys: { work: 'sk-4' },
      tokens: { access: 'tok-5' },
      private_keys: ['pem-6'],
      max_tokens: 4096,
    };

    const fields = redactSettingsDocument(document, { homeDir: '/home/ada' });

    expect(JSON.stringify(fields)).not.toMatch(/auth-secret|sk-\d|tok-5|pem-6/);
    expect(fields.filter((field) => field.presentation === 'value')).toEqual([
      { path: 'max_tokens', presentation: 'value', value: '4096' },
    ]);
  });

  it('shows only the names of environment variables and headers', () => {
    const document = {
      env: { GITHUB_PAT: 'PRIVATE', EDITOR: 'PRIVATE' },
      mcp_servers: { docs: { env: { SLACK: 'PRIVATE' }, http_headers: { 'X-Custom': 'PRIVATE' } } },
      mcpServers: { web: { headers: { 'X-Custom': 'PRIVATE' } } },
      shell_environment_policy: { set: { CI: 'PRIVATE' }, inherit: 'core' },
      environment: 'staging',
    };

    expect(redactSettingsDocument(document, { homeDir: '/home/ada' })).toEqual([
      { path: 'env.GITHUB_PAT', presentation: 'redacted' },
      { path: 'env.EDITOR', presentation: 'redacted' },
      { path: 'mcp_servers.docs.env.SLACK', presentation: 'redacted' },
      { path: 'mcp_servers.docs.http_headers.X-Custom', presentation: 'redacted' },
      { path: 'mcpServers.web.headers.X-Custom', presentation: 'redacted' },
      { path: 'shell_environment_policy.set.CI', presentation: 'redacted' },
      { path: 'shell_environment_policy.inherit', presentation: 'value', value: 'core' },
      { path: 'environment', presentation: 'value', value: 'staging' },
    ]);
  });

  it('redacts only the arguments that hold a credential', () => {
    const args = ['serve', '--api-key', 'PRIVATE', '--token=PRIVATE', '--port', '80'];
    const fields = redactSettingsDocument({ args }, { homeDir: '/home/ada' });

    expect(JSON.stringify(fields)).not.toContain('PRIVATE');
    expect(fields.flatMap((field) => ('value' in field ? [field.value] : []))).toEqual([
      'serve',
      '--api-key',
      '--port',
      '80',
    ]);
  });

  it.each([
    'https://mcp.test/sse?api_key=PRIVATE',
    'curl -H "Authorization: Bearer PRIVATE" https://api.test',
    "curl -H 'X-Api-Key: PRIVATE' https://api.test",
    'curl -H "Authorization: Basic UFJJVkFURQ=="',
    'deploy --token="PRIVATE" now',
    'TOKEN=PRIVATE ./run.sh',
    'curl https://ada:PRIVATE@api.test/hook',
    '["curl", "--token", "PRIVATE"]',
    'Bash(export GITHUB_PAT=PRIVATE)',
    '-----BEGIN OPENSSH PRIVATE KEY-----\nPRIVATE',
    'Bash(API_KEY=PRIVATE curl https://x.test:*)',
    'WebFetch(https://x.test/?token=PRIVATE)',
    "bash -c 'export API_KEY=PRIVATE && node hook.js'",
    'PGPASSWORD=PRIVATE psql',
    'server --key PRIVATE',
  ])('redacts the setting %j', (value) => {
    expect(redactSettingsDocument({ command: value }, { homeDir: '/home/ada' })).toEqual([
      { path: 'command', presentation: 'redacted' },
    ]);
  });

  it.each([
    'bunx biome check --max-tokens 4096',
    'Bash(gh auth status:*)',
    'https://mcp.test/sse?mode=auth',
    'Start with the basic setup, then ask.',
    '["git", ["status", "log"]]',
    'Bash(API_KEY=$API_KEY curl https://x.test:*)',
    'server --key server.pem',
    'curl -H "Authorization: Bearer $' + '{TOKEN}" https://api.test',
  ])('keeps the setting %j visible', (value) => {
    expect(redactSettingsDocument({ command: value }, { homeDir: '/home/ada' })).toEqual([
      { path: 'command', presentation: 'value', value },
    ]);
  });

  it('redacts every leaf below a credential-shaped key, not just scalar leaves', () => {
    expect(
      redactSettingsDocument(
        {
          token: { github: 'ghp-visible-token' },
          auth: { secret: 'visible-secret', url: 'https://auth.example.com' },
        },
        { homeDir: '/home/ada' }
      )
    ).toEqual([
      { path: 'token.github', presentation: 'redacted' },
      { path: 'auth.secret', presentation: 'redacted' },
      { path: 'auth.url', presentation: 'redacted' },
    ]);
  });

  it('redacts a credential-shaped value under an innocuous key', () => {
    expect(
      redactSettingsDocument(
        {
          endpoint: 'https://ada:password@example.com/api',
        },
        { homeDir: '/home/ada' }
      )
    ).toEqual([
      {
        path: 'endpoint',
        presentation: 'redacted',
      },
    ]);
  });

  it('marks cache, session, installation, statsig, and credentials subtrees as omitted', () => {
    const fields = redactSettingsDocument(
      {
        autoReviewAvailabilityCache: { token: 'cache-secret' },
        privacyCache: { email: 'ada@example.com' },
        statsigAssignments: { experiment: 'variant' },
        installation_id: 'machine-id',
        sessionState: { id: 'session-id' },
        nested: {
          credentials: {
            username: 'ada',
            password: 'credential-secret',
          },
          visible: true,
        },
      },
      { homeDir: '/home/ada' }
    );

    expect(fields).toEqual([
      { path: 'autoReviewAvailabilityCache', presentation: 'omitted' },
      { path: 'privacyCache', presentation: 'omitted' },
      { path: 'statsigAssignments', presentation: 'omitted' },
      { path: 'installation_id', presentation: 'omitted' },
      { path: 'sessionState', presentation: 'omitted' },
      { path: 'nested.credentials', presentation: 'omitted' },
      {
        path: 'nested.visible',
        presentation: 'value',
        value: 'true',
      },
    ]);
  });

  it('never lets the content behind a marker reach the serialized snapshot', () => {
    for (let index = 0; index < 96; index += 1) {
      const secret = `omitted-secret-${index}-${(index * 15_485_863).toString(36)}`;
      const documents = [
        { authInfo: { email: secret } },
        { sessionState: { transcript: [secret, { nested: secret }] } },
        { privacyCache: { entries: { [secret]: secret } } },
        { statsigStable: secret },
        { installation_id: secret },
        { nested: { credentials: { account: secret } } },
      ];

      for (const document of documents) {
        const fields = redactSettingsDocument(document, { homeDir: '/home/ada' });
        expect(fields.every((field) => field.presentation === 'omitted')).toBe(true);
        expect(JSON.stringify(fields)).not.toContain(secret);
      }
    }
  });

  it('relativizes the home directory in field paths and values', () => {
    expect(
      redactSettingsDocument(
        {
          paths: {
            '/home/ada/projects/mango': '/home/ada/projects/mango/config.toml',
          },
        },
        { homeDir: '/home/ada' }
      )
    ).toEqual([
      {
        path: 'paths.~/projects/mango',
        presentation: 'value',
        value: '~/projects/mango/config.toml',
      },
    ]);
  });

  it('never retains generated credential values in redacted output', () => {
    for (let index = 0; index < 128; index += 1) {
      const secret = `generated-secret-${index}-${(index * 2_654_435_761).toString(36)}`;
      const serialized = JSON.stringify(
        redactSettingsDocument({ apiKey: secret }, { homeDir: '/home/ada' })
      );

      expect(serialized).not.toContain(secret);
    }
  });

  it('keeps injected secrets out of a fuzz corpus of settings-shaped documents', () => {
    for (let index = 0; index < 96; index += 1) {
      const secret = `fuzz-secret-${index}-${(index * 97_531).toString(36)}`;
      const documents = [
        { permissions: { apiKey: secret } },
        { hooks: [{ environment: { accessToken: secret } }] },
        { credentials: { account: secret } },
        { authInfo: { email: secret } },
        { endpoint: `Bearer ${secret}` },
      ];

      for (const document of documents) {
        const serialized = JSON.stringify(
          redactSettingsDocument(document, { homeDir: '/home/ada' })
        );
        expect(serialized).not.toContain(secret);
      }
    }
  });
});
