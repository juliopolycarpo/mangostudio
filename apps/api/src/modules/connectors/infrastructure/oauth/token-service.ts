/**
 * OAuth token bundle lifecycle, shared by all OAuth connectors — the only
 * reader/writer of the persisted bundle after the OAuth flow completes.
 *
 * Refresh tokens rotate on every refresh, so a concurrent double-refresh would
 * invalidate one of the rotated tokens. Refreshes are therefore single-flight
 * per connector id, and the rotated bundle is persisted before it is returned.
 */

import type { StoredSecretsLeft } from '@mangostudio/shared/secrets';
import type { SecretMetadataRow } from '@mangostudio/shared/types';

import { recordSecretValidation } from '../../../../services/secret-store/metadata';
import { removeStoredSecrets } from '../../../../services/secret-store/remove-stored-secrets';
import { bunSecretStore, type SecretStore } from '../../../../services/secret-store/store';
import {
  type FetchLike,
  type OAuthProviderProfile,
  OAuthReauthRequiredError,
  type OAuthTokenBundle,
  parseTokenBundle,
  refreshTokenGrant,
} from './token-client';

/** Refresh the access token when it expires within this window. */
const EXPIRY_SKEW_MS = 60_000;

export interface OAuthTokenServiceConfig<TIdentity extends object> {
  profile: OAuthProviderProfile<TIdentity>;
  /** Secret-store entry name for a connector's bundle. */
  secretName(connectorId: string): string;
  /** Resolved per call so config overrides apply without rebuilding the service. */
  resolveAuthBaseUrl(): string;
}

/** Injectable seams for tests (fake secret store, fake auth server, fixed clock). */
export interface OAuthTokenServiceDeps {
  secretStore?: SecretStore;
  fetchImpl?: FetchLike;
  now?: () => number;
  recordValidation?: typeof recordSecretValidation;
}

export interface OAuthTokenService<TIdentity extends object> {
  /** Returns the stored bundle, refreshing (and persisting the rotation) when near expiry. */
  ensureFreshTokens(connector: SecretMetadataRow): Promise<OAuthTokenBundle<TIdentity>>;
  /**
   * Refreshes regardless of expiry (e.g. after the backend rejected an
   * unexpired access token with 401). Joins an in-flight refresh when present.
   */
  forceRefreshTokens(connector: SecretMetadataRow): Promise<OAuthTokenBundle<TIdentity>>;
  /** Reads and parses the stored bundle without refreshing. */
  readBundle(connectorId: string): Promise<OAuthTokenBundle<TIdentity>>;
  /** Persists a bundle for a connector id. */
  persistBundle(connectorId: string, bundle: OAuthTokenBundle<TIdentity>): Promise<void>;
  /** Deletes the persisted bundle for a connector id, and says what is left if that fails. */
  deleteBundle(connectorId: string): Promise<StoredSecretsLeft | undefined>;
}

/** Flags the connector row so the UI can surface a "sign in again" state. */
export async function markConnectorReauthRequired(
  connector: SecretMetadataRow,
  reauthErrorCode: string,
  options: {
    now?: () => number;
    recordValidation?: typeof recordSecretValidation;
  } = {}
): Promise<void> {
  const now = options.now ?? (() => Date.now());
  const recordValidation = options.recordValidation ?? recordSecretValidation;
  try {
    await recordValidation(connector.id, { validatedAt: now(), error: reauthErrorCode });
  } catch {
    // Best-effort status metadata must not mask the re-auth error itself.
  }
}

export function createOAuthTokenService<TIdentity extends object>(
  config: OAuthTokenServiceConfig<TIdentity>,
  deps: OAuthTokenServiceDeps = {}
): OAuthTokenService<TIdentity> {
  const { profile } = config;
  const secretStore = deps.secretStore ?? bunSecretStore;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const now = deps.now ?? (() => Date.now());
  const recordValidation = deps.recordValidation ?? recordSecretValidation;

  const inflightRefreshes = new Map<string, Promise<OAuthTokenBundle<TIdentity>>>();

  const readBundle = async (connectorId: string): Promise<OAuthTokenBundle<TIdentity>> => {
    const raw = await secretStore.getSecret({
      service: 'mangostudio',
      name: config.secretName(connectorId),
    });
    if (!raw) {
      throw profile.createFlowError(`No stored ${profile.label} tokens found for this connector.`);
    }
    return parseTokenBundle(profile, raw);
  };

  const persistBundle = async (
    connectorId: string,
    bundle: OAuthTokenBundle<TIdentity>
  ): Promise<void> => {
    await secretStore.setSecret(
      { service: 'mangostudio', name: config.secretName(connectorId) },
      JSON.stringify(bundle)
    );
  };

  const deleteBundle = (connectorId: string): Promise<StoredSecretsLeft | undefined> =>
    removeStoredSecrets(
      [{ service: 'mangostudio', name: config.secretName(connectorId), recorded: 'stored' }],
      secretStore
    );

  const refreshAndPersist = async (
    connector: SecretMetadataRow,
    bundle: OAuthTokenBundle<TIdentity>
  ): Promise<OAuthTokenBundle<TIdentity>> => {
    let rotated: OAuthTokenBundle<TIdentity>;
    try {
      rotated = await refreshTokenGrant(profile, {
        bundle,
        authBaseUrl: config.resolveAuthBaseUrl(),
        fetchImpl,
      });
    } catch (error) {
      if (error instanceof OAuthReauthRequiredError) {
        await markConnectorReauthRequired(connector, error.code, { now, recordValidation });
      }
      throw error;
    }
    await persistBundle(connector.id, rotated);
    const connectorExists = await recordValidation(connector.id, {
      validatedAt: now(),
      error: null,
    });
    // Removed during the refresh: the token just stored would outlive it.
    if (!connectorExists) await deleteBundle(connector.id);
    return rotated;
  };

  const refreshSingleFlight = (
    connector: SecretMetadataRow,
    bundle: OAuthTokenBundle<TIdentity>
  ): Promise<OAuthTokenBundle<TIdentity>> => {
    const inflight = inflightRefreshes.get(connector.id);
    if (inflight) return inflight;

    const refresh = refreshAndPersist(connector, bundle).finally(() => {
      inflightRefreshes.delete(connector.id);
    });
    inflightRefreshes.set(connector.id, refresh);
    return refresh;
  };

  return {
    readBundle,
    persistBundle,
    deleteBundle,

    async ensureFreshTokens(connector: SecretMetadataRow): Promise<OAuthTokenBundle<TIdentity>> {
      const bundle = await readBundle(connector.id);
      if (bundle.expiresAt - now() > EXPIRY_SKEW_MS) return bundle;
      return refreshSingleFlight(connector, bundle);
    },

    async forceRefreshTokens(connector: SecretMetadataRow): Promise<OAuthTokenBundle<TIdentity>> {
      return refreshSingleFlight(connector, await readBundle(connector.id));
    },
  };
}
