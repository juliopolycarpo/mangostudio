import { getDb } from '../../../db/database';

/**
 * The users whose turns and catalogs a connector feeds: its owner, or every
 * user when it is shared (`userId` is null, as for a hand-written `config.toml`
 * key).
 *
 * @example
 * for (const id of await listConnectorUserIds(connector)) invalidateUnifiedCatalog(id);
 */
export async function listConnectorUserIds(connector: {
  readonly userId: string | null;
}): Promise<string[]> {
  if (connector.userId !== null) return [connector.userId];
  const users = await getDb().selectFrom('user').select('id').execute();
  return users.map((user) => user.id);
}
