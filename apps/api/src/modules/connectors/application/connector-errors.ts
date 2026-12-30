import { ERROR_CODES } from '@mangostudio/shared/errors';
import type { SecretSource } from '@mangostudio/shared/types';

export class ConnectorNotFoundError extends Error {
  readonly code = ERROR_CODES.NOT_FOUND;
  readonly status = 404;

  constructor() {
    super('Connector not found.');
    this.name = 'ConnectorNotFoundError';
  }
}

/** The key is still in `config.toml` or `.env`, so the connector was not deleted. */
export class ConnectorKeyNotRemovedError extends Error {
  readonly code = ERROR_CODES.CONNECTOR_KEY_NOT_REMOVED;
  readonly status = 500;

  constructor(source: SecretSource, cause: unknown) {
    const file = source === 'environment' ? '.env' : 'config.toml';
    super(
      `The key could not be removed from ${file}, so the connector was not deleted. Check that the file is valid and writable, then try again.`,
      { cause }
    );
    this.name = 'ConnectorKeyNotRemovedError';
  }
}

export class ConnectorOwnershipError extends Error {
  readonly code = ERROR_CODES.OWNERSHIP;
  readonly status = 403;

  constructor() {
    super('Cannot delete a shared connector.');
    this.name = 'ConnectorOwnershipError';
  }
}
