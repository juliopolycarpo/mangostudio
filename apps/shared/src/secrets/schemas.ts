import Type, { type Static } from 'typebox';

/** Where the hub keeps credentials: the machine's keychain, or `secrets.json` when it is set to use a file. */
const SecretPlaceSchema = Type.Union([Type.Literal('keychain'), Type.Literal('file')]);

/** Credentials that may still be stored after the entry they belonged to was removed. */
export const StoredSecretsLeftSchema = Type.Object({
  place: SecretPlaceSchema,
  /** The names to look for there. */
  entries: Type.Array(Type.String({ minLength: 1 }), { minItems: 1 }),
  /**
   * The hub has no record that there was a credential under every name, and the place did not
   * answer, so there may never have been one.
   */
  unconfirmed: Type.Optional(Type.Literal(true)),
});
export type StoredSecretsLeft = Static<typeof StoredSecretsLeftSchema>;

/** The answer of a removal, with what it could not remove. */
export const RemovalResponseSchema = Type.Object({
  success: Type.Literal(true),
  secretsLeft: Type.Optional(StoredSecretsLeftSchema),
});
export type RemovalResponse = Static<typeof RemovalResponseSchema>;
