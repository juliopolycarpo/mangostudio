import { spyOn } from 'bun:test';

import { LOCAL_ENVIRONMENT_ID } from '@mangostudio/shared/environments';

import { getRuntimeClient } from '../../src/services/runtime-client';

/**
 * Runs `intrude` once, right before the hub's next Git command that starts with
 * `command`: another Git process that gets in between the hub's check and its
 * write. Every command still reaches the real Local runtime.
 *
 * @example
 * using _terminal = await interleaveGit(userId, ['stash', 'drop'], () =>
 *   runFixtureGit(workdir, ['stash', 'push'])
 * );
 */
export async function interleaveGit(
  userId: string,
  command: readonly string[],
  intrude: () => Promise<unknown>
): Promise<Disposable> {
  const { git } = await getRuntimeClient(userId, LOCAL_ENVIRONMENT_ID);
  const exec = git.exec.bind(git);
  let pending = true;
  const spy = spyOn(git, 'exec').mockImplementation(async (params, options) => {
    // `runGit` prepends `-c log.showSignature=false`.
    const args = params.args.slice(2);
    if (pending && command.every((part, position) => args[position] === part)) {
      pending = false;
      await intrude();
    }
    return await exec(params, options);
  });
  return {
    [Symbol.dispose]: () => {
      spy.mockRestore();
      if (pending) throw new Error(`expected a Git command: ${command.join(' ')} | received: none`);
    },
  };
}
