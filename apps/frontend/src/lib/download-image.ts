/* global document */
import { hubFileUrl } from './api-base-url';
import { buildGeneratedImageFilename } from './download-filenames';

/**
 * Triggers a browser download of an image URL using a provider-neutral filename.
 *
 * Usage: triggerImageDownload('/images/generated-1.png', 'mangostudio')
 */
export function triggerImageDownload(imageUrl: string, filenamePrefix: string): void {
  const link = document.createElement('a');
  link.href = hubFileUrl(imageUrl);
  // A browser ignores `download` for another origin and opens the file, which must not replace
  // the app.
  link.target = '_blank';
  link.rel = 'noreferrer';
  link.download = buildGeneratedImageFilename(filenamePrefix, Date.now(), imageUrl);
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
}
