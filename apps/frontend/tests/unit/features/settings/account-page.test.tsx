import { beforeEach, describe, expect, it, jest } from 'bun:test';

import type { AccountDeletionPreview, AccountSession } from '@mangostudio/shared/auth';
import { ERROR_CODES } from '@mangostudio/shared/errors';
import { en } from '@mangostudio/shared/i18n';
import userEvent from '@testing-library/user-event';

import { AccountSettingsPage } from '../../../../src/features/settings/account';
import { describeDevice } from '../../../../src/features/settings/account/device';
import { setAuthNavigate } from '../../../../src/lib/auth-navigate';
import { render, screen, waitFor, within } from '../../../support/harness/render';
import { installFetchScenario } from '../../../support/mocks/create-fetch-scenario';
import { setTestChangePassword, setTestSession } from '../../../support/setup/auth-client-stub';

const s = en.settings.account;
const FIREFOX = 'Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0';
const IPHONE =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1';

const session = (overrides: Partial<AccountSession>): AccountSession => ({
  id: 'this',
  current: false,
  userAgent: FIREFOX,
  createdAt: '2026-12-20T12:00:00.000Z',
  lastUsedAt: '2026-12-24T12:00:00.000Z',
  ...overrides,
});
const HERE = session({ current: true });
const PHONE = session({ id: 'phone', userAgent: IPHONE });
const PHONE_NAME = 'Safari on iPhone';

const hub = installFetchScenario();

function answerSessions(...sessions: AccountSession[]) {
  hub.respondWithJson('GET', '/api/account/sessions', { body: { sessions } });
}

const requests = () =>
  hub.fetchMock.mock.calls.map(
    ([input, init]) =>
      `${init?.method ?? 'GET'} ${new URL(input instanceof Request ? input.url : String(input), 'http://localhost').pathname}`
  );

beforeEach(() => {
  setTestSession({ user: { id: 'ada', name: 'Ada', email: 'ada@example.test' } });
  answerSessions(HERE, PHONE);
});

describe('the sessions of the account', () => {
  it('names each browser with its age, and offers no button to end the one in use', async () => {
    render(<AccountSettingsPage />);

    expect(await screen.findByText(PHONE_NAME)).toBeInTheDocument();
    expect(screen.getByText('Firefox on Linux')).toBeInTheDocument();
    expect(screen.getAllByText('Signed in Dec 20, 2026 · last used Dec 24, 2026')).toHaveLength(2);
    expect(screen.getAllByText(s.sessions.current)).toHaveLength(1);
    expect(screen.getAllByRole('button', { name: /^End the session of/ })).toHaveLength(1);
  });

  it('ends one session after a confirmation', async () => {
    const user = userEvent.setup();
    hub.respondWithJson('DELETE', '/api/account/sessions/phone', { status: 204 });
    render(<AccountSettingsPage />);

    await user.click(
      await screen.findByRole('button', { name: `End the session of ${PHONE_NAME}` })
    );
    expect(requests()).not.toContain('DELETE /api/account/sessions/phone');
    answerSessions(HERE);
    await user.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: s.sessions.end })
    );

    await waitFor(() => expect(screen.queryByText(PHONE_NAME)).not.toBeInTheDocument());
    expect(requests()).toContain('DELETE /api/account/sessions/phone');
    expect(screen.queryByRole('button', { name: s.sessions.endOthers })).not.toBeInTheDocument();
  });

  it('ends all others at once', async () => {
    const user = userEvent.setup();
    hub.respondWithJson('DELETE', '/api/account/sessions', { body: { ended: 1 } });
    render(<AccountSettingsPage />);

    await user.click(await screen.findByRole('button', { name: s.sessions.endOthers }));
    await user.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: s.sessions.endOthers })
    );

    expect(await screen.findByText(s.sessions.othersEnded)).toBeInTheDocument();
    expect(requests()).toContain('DELETE /api/account/sessions');
  });

  it('offers a retry when the list cannot be read', async () => {
    hub.respondWithJson('GET', '/api/account/sessions', { status: 500, body: {} });
    render(<AccountSettingsPage />);

    expect(await screen.findByText(s.sessions.loadError)).toBeInTheDocument();
    answerSessions(HERE);
    await userEvent.click(screen.getByRole('button', { name: en.common.retry }));

    expect(await screen.findByText(s.sessions.current)).toBeInTheDocument();
  });
});

describe('changing the password', () => {
  const changePassword = jest.fn();

  beforeEach(() => {
    changePassword.mockReset();
    changePassword.mockResolvedValue({ data: {}, error: null });
    setTestChangePassword(changePassword);
  });

  async function fill(current: string, next: string, repeat = next) {
    const user = userEvent.setup();
    render(<AccountSettingsPage />);
    await user.click(screen.getByRole('button', { name: s.changePassword.open }));
    const field = (label: string) => screen.getByLabelText(label);
    if (current) await user.type(field(s.changePassword.currentLabel), current);
    await user.type(field(s.changePassword.newLabel), next);
    await user.type(field(s.changePassword.repeatLabel), repeat);
    return user;
  }
  const submit = (user: ReturnType<typeof userEvent.setup>) =>
    user.click(screen.getByRole('button', { name: s.changePassword.submit }));

  it('ends the other sessions unless that is turned off', async () => {
    const user = await fill('old-password', 'new-password');
    await submit(user);

    expect(await screen.findByText(s.changePassword.changedEverywhere)).toBeInTheDocument();
    expect(changePassword).toHaveBeenCalledWith({
      currentPassword: 'old-password',
      newPassword: 'new-password',
      revokeOtherSessions: true,
    });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('leaves the other sessions alone when asked to', async () => {
    const user = await fill('old-password', 'new-password');
    await user.click(screen.getByRole('checkbox'));
    await submit(user);

    expect(await screen.findByText(s.changePassword.changed)).toBeInTheDocument();
    expect(changePassword).toHaveBeenCalledWith(
      expect.objectContaining({ revokeOtherSessions: false })
    );
  });

  it.each([
    ['no current password', '', 'new-password', 'new-password', s.changePassword.currentRequired],
    ['a short password', 'old-password', 'short', 'short', '8 to 128 characters'],
    [
      'a different repeat',
      'old-password',
      'new-password',
      'new-passwort',
      s.changePassword.mismatch,
    ],
  ])('sends nothing for %s', async (_name, current, next, repeat, message) => {
    const user = await fill(current, next, repeat);
    await submit(user);

    expect(screen.getByText(message)).toHaveClass('text-danger');
    expect(changePassword).not.toHaveBeenCalled();
  });

  it.each([
    ['a wrong current password', { code: 'INVALID_PASSWORD' }, s.changePassword.wrongCurrent],
    ['another refusal', { code: 'SOMETHING_ELSE' }, s.changePassword.failed],
  ])('explains %s and keeps the form', async (_name, error, message) => {
    changePassword.mockResolvedValue({ data: null, error });
    const user = await fill('old-password', 'new-password');
    await submit(user);

    expect(await screen.findByText(message)).toBeInTheDocument();
    expect(screen.getByLabelText(s.changePassword.newLabel)).toHaveValue('new-password');
  });

  it('says so when the hub does not answer', async () => {
    changePassword.mockRejectedValue(new TypeError('Failed to fetch'));
    const user = await fill('old-password', 'new-password');
    await submit(user);

    expect(await screen.findByText(en.auth.hubUnreachable)).toBeInTheDocument();
  });
});

describe('deleting the account', () => {
  const d = s.deletion;
  const answerPreview = (preview: AccountDeletionPreview) =>
    hub.respondWithJson('GET', '/api/account/deletion', { body: preview });

  async function openDialog(password: string) {
    const user = userEvent.setup();
    render(<AccountSettingsPage />);
    await user.click(screen.getByRole('button', { name: d.open }));
    if (password) await user.type(screen.getByLabelText(d.passwordLabel), password);
    return () => user.click(screen.getByRole('button', { name: d.submit }));
  }

  beforeEach(() =>
    answerPreview({ machines: [], signUpAfter: 'unchanged', databaseCopies: 'none' })
  );

  it('says which machines keep the runtime and what happens to sign-up', async () => {
    answerPreview({
      machines: ['Build box', 'NAS'],
      signUpAfter: 'closed',
      databaseCopies: 'deleted',
    });
    await openDialog('');

    expect(await screen.findByText(/stays installed on Build box and NAS\./)).toBeInTheDocument();
    expect(screen.getByText(d.signUpClosed)).toBeInTheDocument();
    expect(screen.queryByText(d.signUpOpen)).not.toBeInTheDocument();
    expect(screen.getByText(d.copiesDeleted)).toBeInTheDocument();
    expect(screen.queryByText(d.copiesKept)).not.toBeInTheDocument();
  });

  it('deletes with the password and leaves for the sign-in page', async () => {
    const navigate = jest.fn();
    setAuthNavigate(navigate, () => Promise.resolve(false));
    hub.respondWithJson('DELETE', '/api/account', { status: 204 });
    const submit = await openDialog('my-password');
    await submit();

    expect(await screen.findByText(d.deleted)).toBeInTheDocument();
    const call = hub.fetchMock.mock.calls.find(([, init]) => init?.method === 'DELETE');
    expect(call?.[1]?.body).toBe(JSON.stringify({ password: 'my-password' }));
    await waitFor(() => expect(navigate).toHaveBeenCalledTimes(1));
  });

  it('asks for the password before it asks the hub', async () => {
    const submit = await openDialog('');
    await submit();

    expect(screen.getByText(d.passwordRequired)).toBeInTheDocument();
    expect(requests()).not.toContain('DELETE /api/account');
  });

  it.each([
    ['a wrong password', 400, ERROR_CODES.WRONG_PASSWORD, d.wrongPassword],
    ['a key that stays', 500, ERROR_CODES.ACCOUNT_KEY_NOT_REMOVED, d.keyNotRemoved],
    ['work that does not end', 409, ERROR_CODES.CONFLICT, d.busy],
    ['anything else', 500, ERROR_CODES.INTERNAL, d.failed],
  ])('explains %s and keeps the dialog', async (_name, status, code, message) => {
    hub.respondWithJson('DELETE', '/api/account', { status, body: { error: 'refused', code } });
    const submit = await openDialog('my-password');
    await submit();

    expect(await screen.findByText(message)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: d.submit })).toBeEnabled();
  });
});

describe('describeDevice', () => {
  it.each([
    [FIREFOX, 'Firefox', 'Linux'],
    [IPHONE, 'Safari', 'iPhone'],
    [
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0',
      'Edge',
      'Windows',
    ],
    [
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36',
      'Chrome',
      'macOS',
    ],
    [
      'Mozilla/5.0 (Linux; Android 16; Pixel 10) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Mobile Safari/537.36',
      'Chrome',
      'Android',
    ],
    ['curl/8.18.0', null, null],
    [null, null, null],
  ])('reads %s', (userAgent, browser, system) => {
    expect(describeDevice(userAgent)).toEqual({ browser, system });
  });
});
