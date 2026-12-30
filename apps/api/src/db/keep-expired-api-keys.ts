import {
  DeleteQueryNode,
  type KyselyPlugin,
  type PluginTransformQueryArgs,
  type PluginTransformResultArgs,
  QueryNode,
  type QueryResult,
  type RootOperationNode,
  sql,
  TableNode,
  type UnknownRow,
} from 'kysely';

function deletesApiKeys(node: DeleteQueryNode): boolean {
  return node.from.froms.some(
    (from) => TableNode.is(from) && from.table.identifier.name === 'apikey'
  );
}

/**
 * Keeps Better Auth from deleting an API key that has expired.
 *
 * The plugin deletes one the moment a script presents it, and sweeps the rest after most of its
 * other calls, with no option against it. The settings page then said that there were no keys,
 * while the script got a 401 and nobody could see why. The row stays expired, so it admits nothing.
 *
 * @example
 * betterAuth({ database: { db: db.withPlugin(new KeepExpiredApiKeys()), type: 'sqlite' } });
 */
export class KeepExpiredApiKeys implements KyselyPlugin {
  transformQuery({ node }: PluginTransformQueryArgs): RootOperationNode {
    if (!DeleteQueryNode.is(node) || !deletesApiKeys(node)) return node;
    // Better Auth writes dates as ISO strings in UTC, which sort by time.
    const now = new Date().toISOString();
    return QueryNode.cloneWithWhere(
      node,
      sql`("expiresAt" is null or "expiresAt" > ${now})`.toOperationNode()
    );
  }

  transformResult({ result }: PluginTransformResultArgs): Promise<QueryResult<UnknownRow>> {
    return Promise.resolve(result);
  }
}
