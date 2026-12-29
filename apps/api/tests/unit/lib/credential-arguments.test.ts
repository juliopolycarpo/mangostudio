import { describe, expect, it } from 'bun:test';

import {
  findCredentialArguments,
  HIDDEN_VALUE,
  hideCredentialArguments,
} from '../../../src/lib/credential-arguments';

const SECRET = 'sk-value-sentinel';
/** What a server such as mcp-remote expands from its own environment. */
const REFERENCE = '$' + '{API_TOKEN}';

describe('findCredentialArguments', () => {
  it.each([
    [[`--api-key=${SECRET}`], { position: 1, name: '--api-key' }],
    [[`--accessToken=${SECRET}`], { position: 1, name: '--accessToken' }],
    [['serve', '--token', SECRET], { position: 3, name: '--token' }],
    [['run', '-e', `GITHUB_TOKEN=${SECRET}`], { position: 3, name: 'GITHUB_TOKEN' }],
    [[`--env=GITHUB_TOKEN=${SECRET}`], { position: 1, name: 'GITHUB_TOKEN' }],
    [['--header', `Authorization: Bearer ${SECRET}`], { position: 2, name: 'Authorization' }],
    [['--header', `X-Api-Key:${SECRET}`], { position: 2, name: 'X-Api-Key' }],
    [[`--header=X-Api-Key: ${SECRET}`], { position: 1, name: 'X-Api-Key' }],
    [['--password', '$ecret-value-sentinel'], { position: 2, name: '--password' }],
    [['--token', '$' + `{API_TOKEN:-${SECRET}}`], { position: 2, name: '--token' }],
    [['-e', `GITHUB_PAT=${SECRET}`], { position: 2, name: 'GITHUB_PAT' }],
    [[`Bearer ${SECRET}`], { position: 1 }],
    [[`https://mcp.test/sse?api_key=${SECRET}`], { position: 1, name: 'api_key' }],
    [[`--url=https://mcp.test/sse?api_key=${SECRET}`], { position: 1, name: 'api_key' }],
    [[`https://mcp.test/sse?exaApiKey=${SECRET}`], { position: 1, name: 'exaApiKey' }],
    [[`https://mcp.test/sse?key=${SECRET}`], { position: 1, name: 'key' }],
    [[`https://${SECRET}@mcp.test/sse`], { position: 1 }],
    [[`postgresql://app:${SECRET}@db.test/main`], { position: 1 }],
    [[`--auth-url=https://app:${SECRET}@mcp.test`], { position: 1, name: '--auth-url' }],
  ])('finds the credential in %j', (args, expected) => {
    const found = findCredentialArguments(args);

    expect(found).toEqual([expected]);
    expect(JSON.stringify(found)).not.toContain(SECRET);
  });

  it.each([
    [['-y', '@modelcontextprotocol/server-filesystem@1.2.0', '/home/dev/secret-project']],
    [['C:\\Users\\dev\\auth\\server.js', './token/index.ts', '~/api_key/README.md']],
    [['run', 'auth:serve', 'ghcr.io/acme/auth:latest', '--port=8080', '--root=/srv/auth=v2']],
    [['--token-file', '/run/secrets/token', '--auth-type=oauth', '--max-tokens', '4096']],
    [['--auth', 'oauth', '--auth=none', '--token-budget', '1000']],
    [['--no-auth', 'serve', '--token', '--verbose', '-e', 'GITHUB_TOKEN']],
    [['--header', 'Accept: application/json', '--header', `Authorization: Bearer ${REFERENCE}`]],
    [['--header', `Authorization:${REFERENCE}`, '--api-key=']],
    [['--token', '$' + '{API_TOKEN:-}', '--api-key', '$' + '{env:API_KEY}']],
    [['https://mcp.test/sse?mode=auth&page=2', 'ssh://git@host.test/repo.git']],
  ])('leaves %j alone', (args) => {
    expect(findCredentialArguments(args)).toEqual([]);
  });
});

/** One argument that is a command line, a permission rule or a script. */
const COMMANDS_WITH_CREDENTIAL: [string, string | undefined][] = [
  [`Bash(API_KEY=${SECRET} curl https://x.test:*)`, 'API_KEY'],
  [`Bash(curl "https://x.test/v1?api_key=${SECRET}")`, 'api_key'],
  [`WebFetch(https://x.test/?token=${SECRET})`, 'token'],
  [`Bash(curl https://ada:${SECRET}@x.test:*)`, undefined],
  [`bash -c 'export API_KEY=${SECRET} && node hook.js'`, 'API_KEY'],
  [`bash -c "curl -H 'X-Api-Key: ${SECRET}' https://x"`, 'X-Api-Key'],
  [`curl -H"X-Custom-Token: ${SECRET}" https://x`, 'X-Custom-Token'],
  [`PGPASSWORD=${SECRET} psql -h db.test`, 'PGPASSWORD'],
  [`MYSQL_PWD=${SECRET} mysql`, 'MYSQL_PWD'],
  [`export API_KEY=${SECRET}; exec npx server`, 'API_KEY'],
  [`npx server --api-key ${SECRET}`, '--api-key'],
  [`(set API_KEY=${SECRET})&& npx x`, 'API_KEY'],
  [`set "API_KEY=${SECRET}" & npx x`, 'API_KEY'],
  [`$env:API_KEY = '${SECRET}'; npx x`, 'API_KEY'],
  [`$env:API_KEY="${SECRET}"; npx x`, 'API_KEY'],
  [`true|API_KEY=${SECRET} run`, 'API_KEY'],
  [`true;API_KEY=${SECRET} run`, 'API_KEY'],
  [`echo \`curl --token ${SECRET}\``, '--token'],
  [`echo "$(curl --token ${SECRET} https://x)"`, '--token'],
  [`curl -H "Authorization: Basic $(echo -n ada:${SECRET} | base64)"`, 'Authorization'],
  [`API_KEY=$'${SECRET}' run`, 'API_KEY'],
  [`bash -c \\"API_KEY=${SECRET} run\\"`, 'API_KEY'],
  [`ssh host "bash -c \\"API_KEY='${SECRET}' run\\""`, 'API_KEY'],
  [`npm config set //registry.test/:_authToken=${SECRET}`, '_authToken'],
  [`echo don't && API_KEY=${SECRET} run`, 'API_KEY'],
  [`curl https://[::1]/v1?a=1&api_key=${SECRET}`, 'api_key'],
  [`API_KEY="a b ${SECRET}" run`, 'API_KEY'],
];

/** Ordinary commands: a view keeps them readable and an export accepts them. */
const ORDINARY_COMMANDS = [
  'Bash(git status:*)',
  'Bash(gh auth login --with-token)',
  'Bash(docker login --password-stdin registry.test)',
  'git -c credential.helper=store pull && git log --oneline | head -5',
  "bash -c 'cd /srv/auth && exec node server.js --port 80'",
  'PWD=/srv/app NODE_ENV=production node "my server.js"',
  "echo don't use a token (see docs)",
  'curl -H "Authorization: Bearer $TOKEN" https://x.test',
  'curl -H "Authorization: Bearer $(cat /run/secret)" https://x.test',
  'curl -H "Authorization: Basic $(echo -n "$USER:$PASS" | base64)" https://x.test',
  `API_KEY=${REFERENCE} npx server`,
  'Bash(API_KEY=$API_KEY curl https://x.test:*)',
  'API_KEY=$(cat /run/secret); server --token "$api_token"',
  'API_KEY=`cat /run/secret` server',
  'API_KEY= npx server',
  'cmd /c "server --token %API_TOKEN%"',
  '$env:API_TOKEN = Get-Content token.txt; npx server',
  'WebFetch(https://x.test/?token=$TOKEN)',
  'git clone https://x-access-token:$TOKEN@git.test/repo.git',
  'server --key server.pem --cert server.crt',
  'server --tls-key=/etc/tls/server --private-key ./id.pem',
  'docker run -e GOOGLE_APPLICATION_CREDENTIALS=/app/key.json image',
  'server --key "$HOME/tls/server.pem" --key C:\\tls\\server',
];

describe('findCredentialArguments in an argument that is a command line', () => {
  it.each(COMMANDS_WITH_CREDENTIAL)('finds the credential in %j', (command, name) => {
    const expected = [name === undefined ? { position: 2 } : { position: 2, name }];

    expect(findCredentialArguments(['-c', command], 'view')).toEqual(expected);
    expect(findCredentialArguments(['-c', command], 'export')).toEqual(expected);
  });

  it.each(ORDINARY_COMMANDS)('leaves %j alone', (command) => {
    expect(findCredentialArguments(['-c', command], 'view')).toEqual([]);
    expect(findCredentialArguments(['-c', command], 'export')).toEqual([]);
  });

  it('counts a script that is quoted too deeply to read', () => {
    let script = 'true';
    for (let level = 0; level < 8; level += 1) script = `bash -c ${JSON.stringify(script)}`;

    expect(findCredentialArguments([script])).toEqual([{ position: 1 }]);
  });
});

describe('findCredentialArguments with a name that only says "key"', () => {
  it.each([
    [['--key', 'abc'], [2], []],
    [['--key=abc'], [1], []],
    [['STRIPE_KEY=abc'], [1], []],
    [['--key', 'a1b2c3d4e5f6a7b8c9'], [2], [2]],
    [['--key=a1b2c3d4e5f6a7b8c9'], [1], [1]],
    [['--key', 'server.pem', '--key=/etc/tls/server', '-key', 'C:\\tls\\a1b2c3d4e5f6a7b8'], [], []],
    [['--key', REFERENCE, '--public-key', 'a1b2c3d4e5f6a7b8c9', '--key-file', 'x'], [], []],
  ])('finds in %j the places %j for a view and %j for an export', (args, inView, inExport) => {
    const places = (purpose: 'view' | 'export') =>
      findCredentialArguments(args, purpose).map(({ position }) => position);

    expect({ view: places('view'), export: places('export') }).toEqual({
      view: inView,
      export: inExport,
    });
  });
});

describe('findCredentialArguments on hostile input', () => {
  const LENGTH = 200_000;

  it.each([
    '$' + '{',
    '$' + '{A:-',
    '$(',
    '$(a',
    '`',
    '"',
    "'",
    '"\\"',
    '\\',
    '(',
    'a=',
    'a:',
    'a.',
    'a://',
    'a://b@',
    'https://x?a=1&',
    'bearer ',
    'basic x',
    '-----BEGIN A ',
    '--key ',
    '$(echo ',
    ' ',
    'a',
  ])('reads %j repeated to 200,000 characters within five seconds', (piece) => {
    const text = piece.repeat(Math.ceil(LENGTH / piece.length));
    const started = performance.now();

    findCredentialArguments([text, `x "${text}"`]);

    expect(performance.now() - started).toBeLessThan(5_000);
  });
});

describe('hideCredentialArguments', () => {
  it('replaces the words that hold a credential and keeps the others', () => {
    expect(hideCredentialArguments('bunx', ['server', '--token', SECRET, '--fast'])).toEqual({
      command: 'bunx',
      args: ['server', '--token', HIDDEN_VALUE, '--fast'],
    });
  });

  it('replaces a command that holds one itself', () => {
    expect(hideCredentialArguments(`API_KEY=${SECRET} run`, [])).toEqual({
      command: HIDDEN_VALUE,
      args: [],
    });
  });

  it('keeps the missing command of a server that has none', () => {
    expect(hideCredentialArguments(null, [])).toEqual({ command: null, args: [] });
  });
});
