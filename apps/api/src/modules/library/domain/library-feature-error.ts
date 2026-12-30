/**
 * Raised when a machine's runtime does not advertise `features.library`, so
 * none of the library RPCs can be asked at all. Lives in `domain` for the same
 * reason `LibraryRequestError` does: the library service and the probing
 * service both raise it, and the probing service cannot import the library
 * service without closing a cycle.
 */

export class LibraryFeatureUnavailableError extends Error {
  readonly code = 'LIBRARY_FEATURE_UNAVAILABLE' as const;
  constructor(message: string) {
    super(message);
    this.name = 'LibraryFeatureUnavailableError';
  }
}

/**
 * Refuses a machine that has no library RPCs, by the manifest of the very
 * connection the caller is about to use.
 *
 * @example
 * assertLibrarySupported(client, scope.environmentId);
 */
export function assertLibrarySupported(
  client: { readonly manifest: { readonly features: { readonly library: boolean } } },
  environmentId: string
): void {
  if (client.manifest.features.library) return;
  throw new LibraryFeatureUnavailableError(
    `Environment "${environmentId}" does not advertise library discovery.`
  );
}
