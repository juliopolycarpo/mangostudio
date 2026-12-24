import Type, { type Static } from 'typebox';

/** Answer of `GET /api/auth/sign-up-status`, read by the sign-in pages before anyone is signed in. */
export const SignUpStatusSchema = Type.Object({
  /** Whether a sign-up sent now would be admitted. The sign-up itself is what enforces it. */
  open: Type.Boolean(),
});
export type SignUpStatus = Static<typeof SignUpStatusSchema>;
