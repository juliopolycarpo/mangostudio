import Type, { type Static } from 'typebox';

/** Answer of `GET /api/auth/sign-up-status`, read by the sign-in pages before anyone is signed in. */
export const SignUpStatusSchema = Type.Object({
  /** Whether a sign-up sent now would be admitted. The sign-up itself is what enforces it. */
  open: Type.Boolean(),
});
export type SignUpStatus = Static<typeof SignUpStatusSchema>;

/** Password length the hub accepts, wherever a password is set. */
export const PASSWORD_MIN_LENGTH = 8;
export const PASSWORD_MAX_LENGTH = 128;

/** Whether the hub accepts a password of this length. Counts UTF-16 units, as Better Auth does. */
export function isPasswordLengthValid(password: string): boolean {
  return password.length >= PASSWORD_MIN_LENGTH && password.length <= PASSWORD_MAX_LENGTH;
}

/** An account as `GET /api/control/accounts` names it to the CLI. */
export const HubAccountSchema = Type.Object({
  id: Type.String(),
  name: Type.String(),
  email: Type.String(),
});
export type HubAccount = Static<typeof HubAccountSchema>;

export const HubAccountListSchema = Type.Object({ accounts: Type.Array(HubAccountSchema) });
export type HubAccountList = Static<typeof HubAccountListSchema>;

/** Body of `POST /api/control/reset-password`, which only the CLI on the hub's machine can send. */
export const HubPasswordResetBodySchema = Type.Object(
  {
    userId: Type.String({ minLength: 1 }),
    // The hub checks the length itself, so a refusal never echoes the value.
    password: Type.String(),
  },
  { additionalProperties: false }
);
export type HubPasswordResetBody = Static<typeof HubPasswordResetBodySchema>;

export const HubPasswordResetResponseSchema = Type.Object({
  /** Sessions the reset ended. */
  endedSessions: Type.Integer({ minimum: 0 }),
  /** API keys of the account, which a password reset leaves working. */
  apiKeys: Type.Integer({ minimum: 0 }),
});
export type HubPasswordResetResponse = Static<typeof HubPasswordResetResponseSchema>;

/** One signed-in browser of an account. Never carries the session token, which is a credential. */
export const AccountSessionSchema = Type.Object({
  id: Type.String(),
  /** The session that asked. */
  current: Type.Boolean(),
  /** The `User-Agent` the browser sent when it signed in. */
  userAgent: Type.Union([Type.String(), Type.Null()]),
  createdAt: Type.String(),
  /** When the session was last extended by use, which happens at most once a day. */
  lastUsedAt: Type.String(),
});
export type AccountSession = Static<typeof AccountSessionSchema>;

/** Answer of `GET /api/account/sessions`: the asking session first, then the last used. */
export const AccountSessionListSchema = Type.Object({ sessions: Type.Array(AccountSessionSchema) });
export type AccountSessionList = Static<typeof AccountSessionListSchema>;

/** Answer of `DELETE /api/account/sessions`, which ends every session but the asking one. */
export const EndOtherSessionsResponseSchema = Type.Object({ ended: Type.Integer({ minimum: 0 }) });
export type EndOtherSessionsResponse = Static<typeof EndOtherSessionsResponseSchema>;

/** Answer of `GET /api/account/deletion`: what a deletion would leave and change. */
export const AccountDeletionPreviewSchema = Type.Object({
  /** Machines that keep the MangoStudio runtime installed there, by name. */
  machines: Type.Array(Type.String()),
  /** Whether people can sign up afterwards; `unchanged` while other accounts exist. */
  signUpAfter: Type.Union([
    Type.Literal('unchanged'),
    Type.Literal('open'),
    Type.Literal('closed'),
  ]),
  /**
   * What happens to the copies of the database that the hub saved before updates, which hold the
   * account too: they go with the last account, and are kept while other accounts need them.
   */
  databaseCopies: Type.Union([Type.Literal('none'), Type.Literal('deleted'), Type.Literal('kept')]),
});
export type AccountDeletionPreview = Static<typeof AccountDeletionPreviewSchema>;

/** Body of `DELETE /api/account`. */
export const AccountDeletionBodySchema = Type.Object(
  { password: Type.String({ minLength: 1, maxLength: PASSWORD_MAX_LENGTH }) },
  { additionalProperties: false }
);
export type AccountDeletionBody = Static<typeof AccountDeletionBodySchema>;
