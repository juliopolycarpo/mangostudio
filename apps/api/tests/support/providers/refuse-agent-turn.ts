import type { AIProvider } from '../../../src/services/providers/types';

/**
 * `generateAgentTurnStream` of a fake whose test never runs an agent turn: one
 * that starts anyway fails by name instead of ending with no output.
 *
 * @example registerProvider({ ...fakeTitles, generateAgentTurnStream: refuseAgentTurn });
 */
export const refuseAgentTurn: AIProvider['generateAgentTurnStream'] = (request) => {
  throw new Error(
    `(fake provider): expected no agent turn | received one for model "${request.modelName}"`
  );
};
