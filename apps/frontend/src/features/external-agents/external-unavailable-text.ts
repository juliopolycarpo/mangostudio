import type {
  ExternalAgentDescriptor,
  ExternalAgentRemedy,
  ExternalAgentUnavailableReason,
} from '@mangostudio/shared/external-agents';
import { EXTERNAL_AGENT_UNAVAILABLE_REASONS } from '@mangostudio/shared/external-agents/values';
import type { CoreMessages } from '@mangostudio/shared/i18n';

import { formatMessage } from '@/lib/i18n-format';
import { ApiError } from '@/lib/utils';

/**
 * The reason a descriptor is unusable when it names none: discovery reports an
 * agent that is not there, or is signed out, without a typed `unavailableReason`.
 */
export function impliedUnavailableReason(
  descriptor: Pick<ExternalAgentDescriptor, 'unavailableReason' | 'installed' | 'authState'>
): ExternalAgentUnavailableReason | undefined {
  if (descriptor.unavailableReason) return descriptor.unavailableReason;
  if (!descriptor.installed) return 'not-installed';
  if (descriptor.authState === 'signed-out') return 'signed-out';
  return undefined;
}

/**
 * The sentence for an unavailable reason, with `{version}` filled in.
 *
 * `version-unsupported` is the one reason whose copy names a build, and not
 * every caller has one to name: the selector reads the adapter's pin off the
 * descriptor, while a send refusal carries only the reason. Both go through
 * here so a missing version degrades to the same readable fallback instead of
 * printing a literal placeholder.
 *
 * @example
 * externalUnavailableText('version-unsupported', t, descriptor.requiredVersion);
 */
export function externalUnavailableText(
  reason: ExternalAgentUnavailableReason,
  t: CoreMessages,
  requiredVersion?: string
): string {
  const version = requiredVersion ?? t.externalAgents.selector.unknownVersion;
  return formatMessage(t.externalAgents.unavailable[reason], { version });
}

/**
 * One line for a surface that has no room for a card: the reason in the selector's words, then the
 * thing to do about it (the sign-in command, or the install or update action's name).
 *
 * The remedy is the hub's, never text out of the vendor's error, and nothing here runs it. A remedy
 * that is only a link elsewhere, or has no action, leaves the sentence alone.
 *
 * @example
 * externalRefusalLine({ unavailableReason: 'signed-out', remedy: { kind: 'sign-in', command: 'codex login' } }, t);
 * // 'Installed, but signed out: codex login'
 */
export function externalRefusalLine(
  refusal: {
    readonly unavailableReason: ExternalAgentUnavailableReason;
    readonly remedy?: ExternalAgentRemedy | undefined;
    readonly requiredVersion?: string | undefined;
  },
  t: CoreMessages
): string {
  const sentence = externalUnavailableText(refusal.unavailableReason, t, refusal.requiredVersion);
  const remedy = refusal.remedy;
  if (remedy?.kind === 'sign-in' && remedy.command) return `${sentence}: ${remedy.command}`;
  if (remedy?.kind === 'install' || remedy?.kind === 'update') {
    return `${sentence}: ${t.externalAgents.remedy[remedy.kind]}`;
  }
  return sentence;
}

/**
 * The refusal's own reason, said in the user's language.
 *
 * The server sends `unavailableReason` as a field rather than interpolating it
 * into its sentence, and this is the half that makes that worth doing: the wire
 * token is developer vocabulary (`version-unsupported` is not something to show
 * anyone) and the catalog that turns it into a sentence lives here. The English
 * `message` beside it stays as the fallback for an External API consumer that
 * renders nothing itself.
 *
 * `{version}` is the one reason whose copy names a build. The refusal carries it
 * as `requiredVersion` when the descriptor knew one; without it the selector's
 * fallback keeps the sentence readable rather than printing a literal placeholder.
 *
 * @example
 * externalRefusalReasonText(error, t) ?? resolveApiErrorMessage(error, t.errors.textGenerationFailed);
 */
export function externalRefusalReasonText(error: unknown, t: CoreMessages): string | undefined {
  if (!(error instanceof ApiError)) return undefined;
  const reason = error.details?.unavailableReason;
  if (!reason || !isExternalAgentUnavailableReason(reason)) return undefined;
  const required = error.details?.requiredVersion;
  return externalUnavailableText(reason, t, typeof required === 'string' ? required : undefined);
}

function isExternalAgentUnavailableReason(value: string): value is ExternalAgentUnavailableReason {
  return (EXTERNAL_AGENT_UNAVAILABLE_REASONS as readonly string[]).includes(value);
}
