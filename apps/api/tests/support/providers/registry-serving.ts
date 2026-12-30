/**
 * The registry exports a turn reads, answering as if a connector of `provider` had
 * every model switched on. For suites that mock the registry and the database.
 *
 * @example
 * await mockModule('…/core/provider-registry', () => registryServing(provider));
 */
export function registryServing<P extends { readonly providerType: string }>(provider: P) {
  return {
    listProvidersEnablingModel: () => Promise.resolve([provider.providerType]),
    getProvider: () => provider,
  };
}
