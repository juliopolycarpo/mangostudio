import { createLazyFileRoute, Link, useRouter } from '@tanstack/react-router';
import { useEffect, useState } from 'react';

import { BrandLockup } from '@/components/layout/BrandLockup';
import { Button } from '@/components/ui/Button';
import { Callout } from '@/components/ui/Callout';
import { Card } from '@/components/ui/Card';
import { Input } from '@/components/ui/Input';
import { useI18n } from '@/hooks/use-i18n';
import { useSignUpStatus } from '@/hooks/use-sign-up-status';
import { authClient } from '@/lib/auth-client';

export const Route = createLazyFileRoute('/login')({
  component: LoginPage,
});

function LoginPage() {
  const router = useRouter();
  const { t } = useI18n();
  const signUp = useSignUpStatus();
  const { data: session, isPending } = authClient.useSession();
  const { redirect } = Route.useSearch();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [failure, setFailure] = useState<'refused' | 'unreachable' | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!isPending && session?.user) {
      // history.push accepts a full href (path + search + hash); navigate({ to })
      // expects a typed route path. `redirect` is already sanitized by the
      // route's validateSearch in login.tsx.
      router.history.push(redirect ?? '/');
    }
  }, [session?.user, isPending, router, redirect]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    setFailure(null);

    try {
      await authClient.signIn.email(
        { email, password },
        {
          // The server's sentence is English and says what its library thinks, not
          // what to do. Whatever refused the request, the person gets the same
          // translated line, in the page's language.
          onError: () => {
            setFailure('refused');
          },
        }
      );
    } catch {
      // No answer from the hub rejects the call; `onError` only hears refusals.
      setFailure('unreachable');
    }
    setLoading(false);
  };

  // Anchored to a fixed offset from the top rather than centred: a centred group
  // moves when the card grows (the error notice, a longer field list), and the
  // form jumps under the cursor of someone retyping. Here only the space below
  // it changes, and both pages put the logo where the other does.
  return (
    <div className="flex min-h-screen flex-col items-center justify-start gap-6 bg-canvas px-4 pb-8 pt-[18vh]">
      <BrandLockup />
      <Card className="w-full max-w-sm rounded-lg">
        <form
          id="login-form"
          onSubmit={(e) => void handleSubmit(e)}
          method="post"
          action="#"
          className="space-y-5"
        >
          <h1 className="text-title font-semibold text-fg">{t.auth.loginTitle}</h1>

          {failure && (
            <Callout
              tone="danger"
              role="alert"
              title={failure === 'unreachable' ? t.auth.hubUnreachable : t.auth.loginError}
            />
          )}

          <div className="space-y-3">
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

            <Input
              type="password"
              id="password"
              name="password"
              label={t.auth.passwordLabel}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete="current-password"
              required
            />
          </div>

          <Button type="submit" size="lg" loading={loading} className="w-full">
            {loading ? t.auth.loginLoading : t.auth.loginButton}
          </Button>

          {/* The line keeps its height while the hub answers, so a closed hub never
              shows a sign-up link first and takes it back. */}
          <p className="min-h-5 text-center text-sm text-fg-muted">
            {signUp.pending ? null : signUp.closed ? (
              t.auth.signupClosed
            ) : (
              <>
                {t.auth.noAccount}{' '}
                <Link to="/signup" className="text-accent-fg underline underline-offset-2">
                  {t.auth.signupLink}
                </Link>
              </>
            )}
          </p>

          <p className="text-center text-xs text-fg-muted">
            {t.auth.forgotPassword}{' '}
            <code className="whitespace-nowrap font-mono text-fg">mangostudio reset-password</code>
          </p>
        </form>
      </Card>
    </div>
  );
}
