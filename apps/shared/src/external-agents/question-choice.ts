/**
 * The `labelKey` on every choice of a question. A question travels as an approval
 * card, and this is what tells the two apart. It adds no field, so a hub that
 * predates it still accepts the card. The runtime host writes the same text.
 *
 * Browser-safe: no Node builtins.
 */
export const EXTERNAL_QUESTION_CHOICE_LABEL_KEY = 'mangostudio:question-choice';
