/** Asks the real PowerShell for a task that does not exist; nothing is registered or changed. */

import { describe, expect, it } from 'bun:test';

import {
  createUserServiceManager,
  decodePowerShellArgv,
  defaultUserServiceExecDeps,
  powershellArgv,
} from '@mangostudio/shared/machine/service';

import { HUB_SERVICE_IDENTITY } from '../../../../src/modules/machine/domain/hub-service-identity';

/** The status of a task that is not there, with `setup` run before the query. */
function missingTaskStatus(setup: string) {
  const deps = defaultUserServiceExecDeps();
  return createUserServiceManager(
    { ...HUB_SERVICE_IDENTITY, taskName: 'MangoStudio Test Task That Does Not Exist' },
    {
      ...deps,
      exec: (argv, options) =>
        deps.exec(powershellArgv(`${setup}\n${decodePowerShellArgv(argv)}`), options),
    }
  ).status();
}

describe.skipIf(process.platform !== 'win32')('scheduled task status', () => {
  it('reports a missing task as not installed', async () => {
    const status = await missingTaskStatus('');
    expect(status).toMatchObject({ installed: false, manager: { activeState: 'absent' } });
    expect(status.error).toBeUndefined();
  }, 60_000);

  // Like the real cmdlet, the stand-in writes its failure as an error that `-ErrorAction` can hide.
  it.each(['ConnectionError', 'ObjectNotFound'])(
    'reports a query that fails with %s as an error, not as a missing task',
    async (category) => {
      const status = await missingTaskStatus(
        `function Get-ScheduledTask { [CmdletBinding()] param($TaskName) Write-Error 'the scheduler does not answer' -Category ${category} }`
      );
      expect(status.error).toContain('the scheduler does not answer');
    },
    60_000
  );
});
