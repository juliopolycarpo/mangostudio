/**
 * Which browser origins the hub answers. The CORS middleware, Better Auth and the
 * WebSocket handshakes all ask here, so they cannot disagree.
 */

import { getConfig } from './config';
import { parseIpAddress } from './ip-address';

const ALL_ADDRESSES = new Set(['0.0.0.0', '::']);

/**
 * The configured origins, plus the page's own when a hub that listens on every
 * address is opened by IP address or as `localhost`. Which addresses those are is
 * not known at startup: they change, and a container cannot see its host's.
 *
 * A name is not trusted this way. Whoever owns a domain can point it at this hub,
 * and its pages would then count as the hub's own. An address cannot be pointed
 * elsewhere. Names go in `server.allowedOrigins`.
 *
 * @example
 * const allowed = allowedBrowserOrigins(request.headers).includes(origin);
 */
export function allowedBrowserOrigins(headers?: Headers): readonly string[] {
  const { corsOrigins, server } = getConfig();
  const host = headers?.get('host');
  const origin = headers?.get('origin');
  if (!host || !origin || !ALL_ADDRESSES.has(server.host)) return corsOrigins;

  // A browser writes both headers in the same form, so equal text is the same place.
  if (origin !== `http://${host}`) return corsOrigins;
  const hostname = host.replace(/:\d+$/, '');
  const cannotBePointedElsewhere = hostname === 'localhost' || parseIpAddress(hostname) !== null;
  return cannotBePointedElsewhere ? [...corsOrigins, origin] : corsOrigins;
}
