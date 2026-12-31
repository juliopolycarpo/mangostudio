import type { ProviderRuntimeAttachment } from '../../../src/services/providers/types';

/** A two-byte PNG attachment as a provider adapter receives it. */
export function runtimeAttachment(
  overrides: Partial<ProviderRuntimeAttachment> = {}
): ProviderRuntimeAttachment {
  return {
    id: 'attachment-a',
    originalName: 'attachment.png',
    mimeType: 'image/png',
    sizeBytes: 2,
    kind: 'image',
    bytes: new Uint8Array([1, 2]),
    ...overrides,
  };
}
