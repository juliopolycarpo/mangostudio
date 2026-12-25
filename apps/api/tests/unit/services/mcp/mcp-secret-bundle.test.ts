import { describe, expect, it } from 'bun:test';

import {
  mcpEnvSecrets,
  mcpHeaderSecrets,
  type McpSecretOwner,
} from '../../../../src/services/mcp/mcp-secret-bundle';
import { InMemorySecretStore } from '../../../support/mocks/mock-secret-store';

function inPrimary(id: string): McpSecretOwner {
  return { id, secretSlot: 'primary' };
}

describe.each([
  { label: 'mcp header secrets', bundle: mcpHeaderSecrets, key: 'mangostudio:mcp-headers' },
  { label: 'mcp stdio environment secrets', bundle: mcpEnvSecrets, key: 'mangostudio:mcp-env' },
])('$label', ({ bundle, key }) => {
  it('round-trips a bundle and exposes sorted names only', async () => {
    const store = new InMemorySecretStore();
    const values = { Z_TOKEN: 'z-secret', A_TOKEN: 'a-secret' };

    await bundle.persist(inPrimary('server-1'), values, store);

    expect(await bundle.read(inPrimary('server-1'), store)).toEqual(values);
    expect(await bundle.listNames(inPrimary('server-1'), store)).toEqual(['A_TOKEN', 'Z_TOKEN']);
    expect(store.store.get(`${key}:server-1`)).toBe(JSON.stringify(values));
  });

  it('keeps bundles isolated per server', async () => {
    const store = new InMemorySecretStore();
    await bundle.persist(inPrimary('server-1'), { TOKEN: 'one' }, store);
    await bundle.persist(inPrimary('server-2'), { TOKEN: 'two' }, store);

    expect(await bundle.read(inPrimary('server-1'), store)).toEqual({ TOKEN: 'one' });
    expect(await bundle.read(inPrimary('server-2'), store)).toEqual({ TOKEN: 'two' });
  });

  it('persisting an empty map removes the stored bundle', async () => {
    const store = new InMemorySecretStore();
    await bundle.persist(inPrimary('server-1'), { TOKEN: 'one' }, store);

    await bundle.persist(inPrimary('server-1'), {}, store);

    expect(store.store.size).toBe(0);
    expect(await bundle.read(inPrimary('server-1'), store)).toEqual({});
  });

  it('treats missing or malformed bundles as empty', async () => {
    const store = new InMemorySecretStore();
    expect(await bundle.read(inPrimary('missing'), store)).toEqual({});

    store.store.set(`${key}:server-1`, 'not-json');
    expect(await bundle.read(inPrimary('server-1'), store)).toEqual({});

    store.store.set(`${key}:server-2`, JSON.stringify(['array']));
    expect(await bundle.read(inPrimary('server-2'), store)).toEqual({});

    store.store.set(`${key}:server-3`, JSON.stringify({ good: 'yes', bad: 42 }));
    expect(await bundle.read(inPrimary('server-3'), store)).toEqual({ good: 'yes' });
  });

  it('reads an unavailable store as empty', async () => {
    const store = new InMemorySecretStore();
    await bundle.persist(inPrimary('server-1'), { TOKEN: 'one' }, store);
    store.available = false;

    expect(await bundle.read(inPrimary('server-1'), store)).toEqual({});
  });

  it('removal is idempotent and swallows store failures', async () => {
    const store = new InMemorySecretStore();
    await bundle.persist(inPrimary('server-1'), { TOKEN: 'one' }, store);

    await bundle.remove('server-1', undefined, store);
    await bundle.remove('server-1', undefined, store);
    expect(store.store.size).toBe(0);

    store.available = false;
    await bundle.remove('server-1', undefined, store);
  });

  it('reads only the entry the server names and removes the one it does not', async () => {
    const store = new InMemorySecretStore();
    await bundle.persist({ id: 'server-1', secretSlot: 'primary' }, { TOKEN: 'old' }, store);
    await bundle.persist({ id: 'server-1', secretSlot: 'spare' }, { TOKEN: 'new' }, store);

    expect(await bundle.read({ id: 'server-1', secretSlot: 'primary' }, store)).toEqual({
      TOKEN: 'old',
    });
    expect(await bundle.read({ id: 'server-1', secretSlot: 'spare' }, store)).toEqual({
      TOKEN: 'new',
    });
    expect(await bundle.read({ id: 'server-1', secretSlot: 'none' }, store)).toEqual({});

    await bundle.remove('server-1', 'spare', store);
    expect([...store.store.keys()]).toEqual([`${key}:server-1:spare`]);
  });
});
