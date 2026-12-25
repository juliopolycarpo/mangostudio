import { describe, expect, it } from 'bun:test';

import { findCredentialArguments } from '../../../src/lib/credential-arguments';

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
