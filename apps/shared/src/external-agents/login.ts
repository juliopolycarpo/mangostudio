/** Literal login launch metadata; the Rust PTY host reads this same descriptor. */
import login from './login.json';
import type { ExternalAgentTargetId } from './schemas';

/** Display text only; execution always consumes the descriptor's separate argv. */
export function externalAgentLoginCommand(target: ExternalAgentTargetId): string {
  const descriptor = login[target];
  return [descriptor.program, ...descriptor.args].join(' ');
}
