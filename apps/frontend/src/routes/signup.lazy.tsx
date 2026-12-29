import { ERROR_CODES } from '@mangostudio/shared/errors';
import { createLazyFileRoute, Link, useNavigate } from '@tanstack/react-router';
import { useState } from 'react';

import {
  type AuthFailure,
  authFailure,
  AuthFailureCallout,
} from '@/components/layout/AuthFailureCallout';
import { BrandLockup } from '@/components/layout/BrandLockup';
import { Button } from '@/components/ui/Button';
import { Callout } from '@/components/ui/Callout';
import { Card } from '@/components/ui/Card';
import { Input } from '@/components/ui/Input';
import { useI18n } from '@/hooks/use-i18n';
import { useSignUpStatus } from '@/hooks/use-sign-up-status';
import { authClient } from '@/lib/auth-client';

export const Route = createLazyFileRoute('/signup')({
  component: SignupPage,
});

function SignupPage() {
  const navigate = useNavigate();
  const { t } = useI18n();
  const signUp = useSignUpStatus();
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [failure, setFailure] = useState<'closed' | AuthFailure | null>(null);
  const [loading, setLoading] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    setFailure(null);

    try {
      await authClient.signUp.email(
        { name, email, password },
        {
          onSuccess: () => {
            void navigate({ to: '/' });
          },
          // The server's sentence is English and says what its library thinks, not
          // what to do; see the sign-in page.
          // Someone else created the first account while this form was open.
          onError: ({ error }) => {
            setFailure(
              error.code === ERROR_CODES.SIGN_UP_CLOSED ? 'closed' : authFailure(error.code)
            );
          },
        }
      );
    } catch {
      // No answer from the hub rejects the call; `onError` only hears refusals.
      setFailure('unreachable');
    }
    setLoading(false);
  };

  const loginLink = (
    <p className="text-center text-sm text-fg-muted">
      {t.auth.hasAccount}{' '}
      <Link to="/login" className="text-accent-fg underline underline-offset-2">
        {t.auth.loginLink}
      </Link>
    </p>
  );

  if (signUp.closed || failure === 'closed') {
    return (
      <div className="flex min-h-screen flex-col items-center justify-start gap-6 bg-canvas px-4 pb-8 pt-[18vh]">
        <BrandLockup />
        <Card className="w-full max-w-sm space-y-5 rounded-lg">
          <h1 className="text-title font-semibold text-fg">{t.auth.signupTitle}</h1>
          <Callout title={t.auth.signupClosed}>{t.auth.signupClosedHint}</Callout>
          {loginLink}
        </Card>
      </div>
    );
  }

  // Anchored to a fixed offset from the top rather than centred: a centred group
  // moves when the card grows (the error notice, a longer field list), and the
  // form jumps under the cursor of someone retyping. Here only the space below
  // it changes, and both pages put the logo where the other does.
  return (
    <div className="flex min-h-screen flex-col items-center justify-start gap-6 bg-canvas px-4 pb-8 pt-[18vh]">
      <BrandLockup />
      <Card className="w-full max-w-sm rounded-lg">
        <form
          id="signup-form"
          onSubmit={(e) => void handleSubmit(e)}
          method="post"
          action="#"
          className="space-y-5"
        >
          <h1 className="text-title font-semibold text-fg">{t.auth.signupTitle}</h1>

          {failure && <AuthFailureCallout failure={failure} refused={t.auth.signupError} />}

          <div className="space-y-3">
            <Input
              type="text"
              id="name"
              name="name"
              label={t.auth.nameLabel}
              placeholder={t.auth.namePlaceholder}
              value={name}
              onChange={(e) => setName(e.target.value)}
              autoComplete="name"
              required
            />

            <Input
              type="email"
              id="email"
              name="email"
              label={t.auth.emailLabel}
              placeholder={t.auth.emailPlaceholder}
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              autoComplete="email"
              required
            />

            {/* The requirement is a hint under the field, not part of its label:
                the label names the field, and a placeholder is never the
                instruction. */}
            <Input
              type="password"
              id="password"
              name="password"
              label={t.auth.passwordLabel}
              hint={t.auth.passwordHint}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete="new-password"
              minLength={8}
              required
            />
          </div>

          <Button type="submit" size="lg" loading={loading} className="w-full">
            {loading ? t.auth.signupLoading : t.auth.signupButton}
          </Button>

          {loginLink}
        </form>
      </Card>
    </div>
  );
}
