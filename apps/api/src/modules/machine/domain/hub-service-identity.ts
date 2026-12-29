/** How the hub's own service unit is named under each supervisor. */

import type { UserServiceIdentity } from '@mangostudio/shared/machine/service';

export const HUB_SERVICE_DOCS_URL =
  'https://github.com/juliopolycarpo/mangostudio/blob/main/docs/reference/cli.md#service';

export const HUB_SERVICE_IDENTITY: UserServiceIdentity = {
  unitName: 'mangostudio.service',
  launchdLabel: 'com.mangostudio.hub',
  taskName: 'MangoStudio Hub',
  cliName: 'mangostudio',
  docsUrl: HUB_SERVICE_DOCS_URL,
};

/** The unit's name under this platform's supervisor. // Usage: hubServiceUnitName('linux') */
export function hubServiceUnitName(platform: NodeJS.Platform): string {
  if (platform === 'darwin') return HUB_SERVICE_IDENTITY.launchdLabel;
  if (platform === 'win32') return HUB_SERVICE_IDENTITY.taskName;
  return HUB_SERVICE_IDENTITY.unitName;
}
