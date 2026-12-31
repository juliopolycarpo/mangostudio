import type { WorktreePathSemantics } from '../../src/modules/git/domain/worktree-selection';
import { createTargetPaths } from '../../src/services/runtime-client/target-paths';

/** Real path semantics for either style: the hub and the runtime can be different platforms. */
export function worktreePathsFor(pathStyle: 'posix' | 'win32'): WorktreePathSemantics {
  return createTargetPaths({
    pathStyle,
    homeDir: pathStyle === 'win32' ? 'C:\\Users\\dev' : '/home/dev',
  } as Parameters<typeof createTargetPaths>[0]);
}
