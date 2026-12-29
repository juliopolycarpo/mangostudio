import { Callout } from '@/components/ui/Callout';
import { useI18n } from '@/hooks/use-i18n';
import { formatMessage } from '@/lib/i18n-format';

/** Better Auth's code for a page whose address the hub does not trust. */
const INVALID_ORIGIN = 'INVALID_ORIGIN';

export type AuthFailure = 'refused' | 'address' | 'unreachable';

/** What a refusal from the hub means to the person. // Usage: setFailure(authFailure(error.code)) */
export function authFailure(code: unknown): AuthFailure {
  return code === INVALID_ORIGIN ? 'address' : 'refused';
}

/** Why sign-in or sign-up failed; `refused` is the sentence of the page it stands on. */
export function AuthFailureCallout(props: { failure: AuthFailure; refused: string }) {
  const { t } = useI18n();
  if (props.failure === 'address') {
    const origin = { origin: window.location.origin };
    return (
      <Callout
        tone="danger"
        role="alert"
        title={formatMessage(t.auth.addressNotAllowed, origin)}
        className="wrap-anywhere"
      >
        {formatMessage(t.auth.addressNotAllowedHint, origin)}
      </Callout>
    );
  }
  const title = props.failure === 'unreachable' ? t.auth.hubUnreachable : props.refused;
  return <Callout tone="danger" role="alert" title={title} />;
}
