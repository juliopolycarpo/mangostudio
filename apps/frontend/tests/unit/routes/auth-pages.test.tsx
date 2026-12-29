import { afterAll, beforeEach, describe, expect, it, jest, mock } from 'bun:test';

import { ERROR_CODES } from '@mangostudio/shared/errors';
import { en } from '@mangostudio/shared/i18n';
import userEvent from '@testing-library/user-event';
import type { ComponentType } from 'react';

import { render, screen, waitFor } from '../../support/harness/render';
import { installFetchScenario } from '../../support/mocks/create-fetch-scenario';
import { restoreRouter, routerWithLinkStub } from '../../support/mocks/router';
import { setTestSession, setTestSignIn, setTestSignUp } from '../../support/setup/auth-client-stub';

const { mockHistoryPush, mockNavigate, mockSignInEmail, mockSignUpEmail, searchState } = {
  mockHistoryPush: jest.fn(),
  mockNavigate: jest.fn(),
  mockSignInEmail: jest.fn(),
  mockSignUpEmail: jest.fn(),
  searchState: { current: {} as { redirect?: string } },
};

void mock.module(
  '@tanstack/react-router',
  await routerWithLinkStub({
    createLazyFileRoute: () => (config: Record<string, unknown>) => ({
      options: config,
      useSearch: () => searchState.current,
    }),
    useNavigate: () => mockNavigate,
    useRouter: () => ({ history: { push: mockHistoryPush } }),
  })
);

// Static imports are evaluated before any statement above runs, so the
// routes have to come in afterwards or they bind the real router.
const { Route: LoginRoute } = await import('../../../src/routes/login.lazy');
const { Route: SignupRoute } = await import('../../../src/routes/signup.lazy');

const LoginPage = (LoginRoute as unknown as { options: { component: ComponentType } }).options
  .component;
const SignupPage = (SignupRoute as unknown as { options: { component: ComponentType } }).options
  .component;

// The fake is process-wide: hand the real router back so a later file in the
// same run does not render against this file's stubbed `useNavigate`/`useRouter`.
afterAll(restoreRouter);

describe('auth routes', () => {
  const hub = installFetchScenario();

  function answerSignUpStatus(open: boolean) {
    hub.respondWithJson('GET', '/api/auth/sign-up-status', { body: { open } });
  }

  beforeEach(() => {
    answerSignUpStatus(true);
    mockHistoryPush.mockReset();
    mockNavigate.mockReset();
    mockSignInEmail.mockReset();
    mockSignUpEmail.mockReset();
    searchState.current = {};
    // `resetTestSession` clears these substitutes after every test, so each
    // one has to re-install them.
    setTestSignIn(mockSignInEmail);
    setTestSignUp(mockSignUpEmail);
  });

  it('redirects authenticated users from login to the requested route', async () => {
    searchState.current = { redirect: '/settings/providers' };
    setTestSession({ user: { id: 'user-ada', name: 'Ada' } });

    render(<LoginPage />);

    await waitFor(() => {
      expect(mockHistoryPush).toHaveBeenCalledWith('/settings/providers');
    });
  });

  it('submits login credentials and surfaces auth errors', async () => {
    const user = userEvent.setup();
    mockSignInEmail.mockImplementation(
      (
        credentials: { email: string; password: string },
        options?: { onError?: (ctx: { error: { message?: string } }) => void }
      ) => {
        options?.onError?.({ error: { message: 'Bad credentials' } });
        return Promise.resolve(credentials);
      }
    );

    render(<LoginPage />);

    await user.type(screen.getByLabelText(/^email$/i), 'ada@example.com');
    await user.type(screen.getByLabelText(/^password$/i), 'hunter2-pass');
    await user.click(screen.getByRole('button', { name: /sign in/i }));

    expect(mockSignInEmail).toHaveBeenCalledWith(
      { email: 'ada@example.com', password: 'hunter2-pass' },
      expect.objectContaining({ onError: expect.any(Function) })
    );
    // The page's own sentence, in the page's language — not the server's "Bad
    // credentials" — as the callout's title, which is the text colour of a label.
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(en.auth.loginError);
    expect(screen.getByText(en.auth.loginError)).toHaveClass('font-medium', 'text-fg');
    expect(screen.queryByText('Bad credentials')).not.toBeInTheDocument();
  });

  it('names the sign-in page for what it does, under the logo that names the product', async () => {
    render(<LoginPage />);

    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Sign in');
    expect(await screen.findByRole('link', { name: en.auth.signupLink })).toHaveClass('underline');
    // A first-time visitor reads the product's name here, as on onboarding:
    // the mark is decorative beside the word, so it is not announced twice.
    const lockup = screen.getByTestId('brand-lockup');
    expect(lockup).toHaveTextContent(en.common.appName);
    expect(lockup.querySelector('img')).toHaveAttribute('alt', '');
  });

  it('names the command that sets a new password, before anything has failed', () => {
    render(<LoginPage />);

    expect(screen.getByText(en.auth.forgotPassword, { exact: false })).toHaveTextContent(
      'mangostudio reset-password'
    );
  });

  it('leaves the password field empty-looking: no placeholder dressed as a value', () => {
    render(<LoginPage />);

    expect(screen.getByLabelText(/^password$/i)).not.toHaveAttribute('placeholder');
  });

  it('keeps the login submit button in a loading state until the request completes', async () => {
    const user = userEvent.setup();
    let resolveSignIn: (() => void) | undefined;
    mockSignInEmail.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveSignIn = resolve;
        })
    );

    render(<LoginPage />);

    await user.type(screen.getByLabelText(/^email$/i), 'ada@example.com');
    await user.type(screen.getByLabelText(/^password$/i), 'hunter2-pass');
    await user.click(screen.getByRole('button', { name: /sign in/i }));

    expect(screen.getByRole('button', { name: /signing in/i })).toBeDisabled();

    resolveSignIn?.();

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /sign in/i })).not.toBeDisabled();
    });
  });

  it('navigates home after a successful signup', async () => {
    const user = userEvent.setup();
    mockSignUpEmail.mockImplementation(
      (
        payload: { name: string; email: string; password: string },
        options?: { onSuccess?: () => void }
      ) => {
        options?.onSuccess?.();
        return Promise.resolve(payload);
      }
    );

    render(<SignupPage />);

    await user.type(screen.getByLabelText(/^name$/i), 'Ada Lovelace');
    await user.type(screen.getByLabelText(/^email$/i), 'ada@example.com');
    await user.type(screen.getByLabelText(/password/i), 'hunter2-pass');
    await user.click(screen.getByRole('button', { name: /create account/i }));

    expect(mockSignUpEmail).toHaveBeenCalledWith(
      {
        name: 'Ada Lovelace',
        email: 'ada@example.com',
        password: 'hunter2-pass',
      },
      expect.objectContaining({
        onError: expect.any(Function),
        onSuccess: expect.any(Function),
      })
    );
    await waitFor(() => {
      expect(mockNavigate).toHaveBeenCalledWith({ to: '/' });
    });
  });

  it('shows signup errors without navigating away', async () => {
    const user = userEvent.setup();
    mockSignUpEmail.mockImplementation(
      (
        _payload: { name: string; email: string; password: string },
        options?: { onError?: (ctx: { error: { message?: string } }) => void }
      ) => {
        options?.onError?.({ error: { message: 'Email already exists' } });
        return Promise.resolve(undefined);
      }
    );

    render(<SignupPage />);

    await user.type(screen.getByLabelText(/^name$/i), 'Ada Lovelace');
    await user.type(screen.getByLabelText(/^email$/i), 'ada@example.com');
    await user.type(screen.getByLabelText(/password/i), 'hunter2-pass');
    await user.click(screen.getByRole('button', { name: /create account/i }));

    await screen.findByText(en.auth.signupError);
    expect(screen.queryByText('Email already exists')).not.toBeInTheDocument();
    expect(mockNavigate).not.toHaveBeenCalled();
  });

  it.each([
    { page: 'sign-in', Page: LoginPage, submit: en.auth.loginButton },
    { page: 'sign-up', Page: SignupPage, submit: en.auth.signupButton },
  ])('names the address the hub does not accept on the $page page', async ({ Page, submit }) => {
    const user = userEvent.setup();
    const refuseAddress = (
      _payload: unknown,
      options?: { onError?: (ctx: { error: { code?: string } }) => void }
    ) => {
      options?.onError?.({ error: { code: 'INVALID_ORIGIN' } });
      return Promise.resolve(undefined);
    };
    mockSignInEmail.mockImplementation(refuseAddress);
    mockSignUpEmail.mockImplementation(refuseAddress);

    render(<Page />);
    const name = screen.queryByLabelText(/^name$/i);
    if (name) await user.type(name, 'Ada Lovelace');
    await user.type(screen.getByLabelText(/^email$/i), 'ada@example.com');
    await user.type(screen.getByLabelText(/^password$/i), 'hunter2-pass');
    await user.click(screen.getByRole('button', { name: submit }));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(`does not accept sign-in at ${window.location.origin}`);
    expect(alert).toHaveTextContent('allowedOrigins');
  });

  it.each([
    { page: 'sign-in', Page: LoginPage, submit: en.auth.loginButton },
    { page: 'sign-up', Page: SignupPage, submit: en.auth.signupButton },
  ])('says the hub is unreachable and gives the $page button back', async ({ Page, submit }) => {
    const user = userEvent.setup();
    // What the real client does when nothing answers: it rejects, without `onError`.
    const hubIsDown = () => Promise.reject(new TypeError('Failed to fetch'));
    mockSignInEmail.mockImplementation(hubIsDown);
    mockSignUpEmail.mockImplementation(hubIsDown);

    render(<Page />);
    const name = screen.queryByLabelText(/^name$/i);
    if (name) await user.type(name, 'Ada Lovelace');
    await user.type(screen.getByLabelText(/^email$/i), 'ada@example.com');
    await user.type(screen.getByLabelText(/^password$/i), 'hunter2-pass');
    await user.click(screen.getByRole('button', { name: submit }));

    await waitFor(() => {
      expect(screen.queryByRole('alert')?.textContent, 'message on the page').toBe(
        en.auth.hubUnreachable
      );
    });
    expect(screen.getByRole('button', { name: submit })).toBeEnabled();
  });

  it('says that sign-up is closed instead of linking to it', async () => {
    answerSignUpStatus(false);

    render(<LoginPage />);

    // Not even while the hub has yet to answer: a link that vanishes gets clicked.
    expect(screen.queryByRole('link', { name: en.auth.signupLink })).not.toBeInTheDocument();
    expect(await screen.findByText(en.auth.signupClosed)).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: en.auth.signupLink })).not.toBeInTheDocument();
  });

  it('keeps the sign-up link when the hub could not say whether it is open', async () => {
    hub.failWithNetworkError('GET', '/api/auth/sign-up-status');

    render(<LoginPage />);

    expect(await screen.findByRole('link', { name: en.auth.signupLink })).toBeInTheDocument();
  });

  it('explains a closed sign-up page in place of a form that would be refused', async () => {
    answerSignUpStatus(false);

    render(<SignupPage />);

    expect(await screen.findByText(en.auth.signupClosed)).toBeInTheDocument();
    expect(screen.getByText(en.auth.signupClosedHint)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: en.auth.signupButton })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: en.auth.loginLink })).toBeInTheDocument();
  });

  it('explains the refusal when sign-up closed while the form was open', async () => {
    const user = userEvent.setup();
    mockSignUpEmail.mockImplementation(
      (_payload: unknown, options?: { onError?: (ctx: { error: { code: string } }) => void }) => {
        options?.onError?.({ error: { code: ERROR_CODES.SIGN_UP_CLOSED } });
        return Promise.resolve(undefined);
      }
    );

    render(<SignupPage />);
    await user.type(screen.getByLabelText(/^name$/i), 'Ada Lovelace');
    await user.type(screen.getByLabelText(/^email$/i), 'ada@example.com');
    await user.type(screen.getByLabelText(/password/i), 'hunter2-pass');
    await user.click(screen.getByRole('button', { name: en.auth.signupButton }));

    expect(await screen.findByText(en.auth.signupClosed)).toBeInTheDocument();
    expect(screen.queryByText(en.auth.signupError)).not.toBeInTheDocument();
  });

  it('states the password requirement as a hint under the field, not in its label', () => {
    render(<SignupPage />);

    const password = screen.getByLabelText(/^password$/i);
    expect(password).not.toHaveAttribute('placeholder');
    const hint = screen.getByText(en.auth.passwordHint);
    expect(hint).toHaveClass('text-xs', 'text-fg-muted');
    expect(password).toHaveAccessibleDescription(en.auth.passwordHint);
    expect(screen.getByRole('link', { name: en.auth.loginLink })).toHaveClass('underline');
  });
});
