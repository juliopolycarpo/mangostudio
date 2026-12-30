import type { LibraryTargetId } from '../../library';

/**
 * What the hub needs to know about each agent CLI. The runtime owns the rest
 * (binary names, version formats, auth probes) in
 * `crates/mangostudio-runtime-cold/src/probing/detection/agent_cli_definitions.rs`.
 */
export type AgentCliDefinition =
  | { readonly kind: 'self'; readonly targetId: 'mangostudio' }
  | {
      readonly kind: 'cli';
      readonly targetId: Exclude<LibraryTargetId, 'mangostudio'>;
      readonly auth: AgentCliAuthDefinition;
    };

type AgentCliAuthDefinition =
  /** Claude may use a keychain, so a missing file is not a signed-out verdict. */
  | { readonly kind: 'file'; readonly unknownWhenMissing: boolean }
  | { readonly kind: 'config-key' }
  /**
   * Sign-in state is never read: the CLI keeps its credentials in the OS keyring
   * (Antigravity), and reading them, or a token file some installs fall back to,
   * would use the vendor's OAuth material outside its runtime. The probe reports
   * `unknown`; the host learns the real state when the vendor answers `session/new`.
   */
  | { readonly kind: 'not-probed' };

export const AGENT_CLI_DEFINITIONS: readonly AgentCliDefinition[] = [
  { kind: 'self', targetId: 'mangostudio' },
  { kind: 'cli', targetId: 'claude', auth: { kind: 'file', unknownWhenMissing: true } },
  { kind: 'cli', targetId: 'codex', auth: { kind: 'file', unknownWhenMissing: false } },
  { kind: 'cli', targetId: 'cursor', auth: { kind: 'config-key' } },
  { kind: 'cli', targetId: 'antigravity', auth: { kind: 'not-probed' } },
];
